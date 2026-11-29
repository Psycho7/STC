import Fraction from "fraction.js";
import type { Recipe, Stoich } from "@aef/schema";
import type {
  Condensation,
  GroupId,
  ItemId,
  RecipeEdge,
  RecipeGraph,
  RecipeId,
  Replica,
  ReplicaId,
  SccId,
} from "./types";
import { outgoingEdgeKey } from "./types";
import { rationalFromString, type ItemTarget } from "../data/targets";

/**
 * Per-consumer micro-pipeline replication.
 *
 * Walk rules:
 *  - Start at each target-item producer and recurse upstream over the recipe
 *    graph.
 *  - Stop at articulation-point recipes; each emits one shared replica that
 *    every downstream consumer reuses.
 *  - SCC members are always shared: each non-trivial SCC emits one replica per
 *    member, lazily on first reach. Recursing past the SCC follows its boundary
 *    input edges (edges entering from non-SCC sources).
 *  - A byproduct-shared producer (supplies a multi-member SCC member across the
 *    boundary via a non-primary output, or has two or more of its output items
 *    drawn by running consumers) emits one shared replica at its full LP rate,
 *    like an AP. Every reach routes here, so all its consumer paths converge on
 *    the single replica.
 *  - Any other producer replicates per consumer: each consumer call creates its
 *    own Replica with that consumer's rate share.
 *
 * The walker is iterative to dodge JS recursion-depth limits on real packs.
 *
 * Besides the replicas, the walk records `supplyShares`: the committed item
 * flow (items/s) from each SHARED producer recipe to each consumer recipe,
 * keyed by `supplyShareKey`. Shared producers (SCC members, AP-shared,
 * byproduct-shared, seeded target producers) emit once at full LP rate, so their
 * executionRate says nothing about how much any single consumer draws; only
 * the walk knows that apportionment, and computeEdgeRates needs it as the
 * demand-split weight. Per-consumer (non-shared) producers are deliberately
 * NOT recorded: their executionRate * outQty already equals their committed
 * supply, and the absence keeps the driver's fallback path (and clean
 * single-producer wiring) bit-identical.
 *
 * `replicatePerConsumer` is the only entry point used outside this module. It
 * hands off to four sub-orchestrators:
 *   - walkFromTargets    seed and iterative drain
 *   - ensureSccReplicas  per-SCC emission; calls assignSplitRoles per member
 *   - assignSplitRoles   pure looper/deliverer decision
 *   - propagateGroups    pure GroupId derivation
 *
 * plus a private helper `processProducer`, called once per traversed edge to
 * dispatch the four producer roles (SCC member, AP-shared, byproduct-shared,
 * per-consumer). It's stateful glue, not a public seam.
 *
 * `splitConsumerDemand` and `assignSplitRoles` are exported as test surface,
 * not as seams: no production code outside this module imports them. Both are
 * pure, so their rules can be pinned with hand-built records instead of a full
 * RecipeGraph fixture.
 */
const EMPTY_ITEM_SET: ReadonlySet<ItemId> = new Set();

export function replicatePerConsumer(args: {
  g: RecipeGraph;
  articulation: Set<RecipeId>;
  rates: Map<RecipeId, Fraction>;
  condensation: Condensation;
  targets: ReadonlyArray<ItemTarget>;
  augmented?: Set<RecipeId>;
  boundaryShare?: ReadonlyMap<ItemId, Fraction>;
  deficit?: ReadonlyMap<ItemId, Fraction>;
}): { replicas: Replica[]; supplyShares: Map<string, Fraction> } {
  const state = createReplicateState(args);
  walkFromTargets(state);
  return { replicas: state.replicas, supplyShares: state.supplyShares };
}

/**
 * Key of one `supplyShares` entry: committed flow from a producer recipe to a
 * consumer recipe for one item. Recipe-keyed on purpose: recipe ids are stable
 * across the bisim quotient and assemble's split-sibling fan/reroutes, so the
 * driver can recover per-stamp weights without any id translation.
 */
export function supplyShareKey(
  producerRecipeId: RecipeId,
  consumerRecipeId: RecipeId,
  item: string,
): string {
  return `${producerRecipeId}\0${consumerRecipeId}\0${item}`;
}

// ---------------------------------------------------------------------------
// ReplicateState: shared mutable working set
// ---------------------------------------------------------------------------

// Mutable working storage the sub-orchestrators share. `createReplicateState`
// builds it once; the functions below mutate its caches, replica list, and
// worklists in place.
type ReplicateState = {
  // Inputs, held as immutable references.
  readonly g: RecipeGraph;
  readonly articulation: Set<RecipeId>;
  readonly rates: Map<RecipeId, Fraction>;
  readonly condensation: Condensation;
  targets: ReadonlyArray<ItemTarget>;
  // Recipes added by the post-LP graph augmentation: positive LP rate but
  // unreachable from any target cone (disposal absorbers). Seeded like targets.
  readonly augmented: Set<RecipeId>;
  // Residual share per finite-capped item the LP drew from the boundary
  // (boundaryResidualShare): the fraction of the item's consumption in-graph
  // producers cover. Missing entries default to share 1. splitConsumerDemand
  // nets each consumer's per-item demand by it, so walk-seeded replica rates
  // reconcile with the LP when a cap diverts demand to the boundary.
  readonly boundaryShare: ReadonlyMap<ItemId, Fraction>;
  // The LP's unmet demand per item (LpResult.deficit). A target item's deficit
  // comes off its declared draw, so a short target leaves its in-plan consumers
  // fed and the target itself takes the shortfall.
  readonly deficit: ReadonlyMap<ItemId, Fraction>;

  // Output accumulators.
  readonly replicas: Replica[];
  // Committed item flow (items/s) from a shared producer recipe to a consumer
  // recipe, keyed by supplyShareKey. Accumulated across reaches.
  readonly supplyShares: Map<string, Fraction>;

  // Id minting.
  nextId: number;

  // Lazy emission caches.
  readonly sccCreated: Set<SccId>;
  readonly apShared: Map<RecipeId, Replica>;
  readonly byproductShared: Map<RecipeId, Replica>;
  // Non-SCC target-item producers seeded as a full-rate replica in
  // walkFromTargets (plus augmented absorbers). A seed is the authoritative
  // full-LP-rate replica of its recipe (the LP rate already covers the target
  // output plus every internal consumer), so a later reach of it as a producer
  // reuses this replica instead of minting a second copy. Without it a seed
  // that is also an upstream producer of another target over-replicates its
  // whole chain ~2x.
  readonly targetSeeded: Map<RecipeId, Replica>;
  // Declared target draw per (producer recipe, produced item): the portion of
  // the recipe's production of THAT item claimed by the target output. Keyed
  // per item so a draw on a co-product never distorts the primary output's
  // split weight (and vice versa).
  readonly targetDraw: Map<RecipeId, Map<ItemId, Fraction>>;

  // Lookup tables.
  readonly sccById: Map<SccId, Condensation["sccs"][number]>;
  // Positive-LP-rate graph producers per target item (walk seeds); their
  // union is the key set of targetItemsByRecipe.
  readonly producersByTargetItem: Map<ItemId, RecipeId[]>;
  // Inverse view: the target items each seeded producer emits (drives the
  // synthetic target-output role in assignSplitRoles).
  readonly targetItemsByRecipe: Map<RecipeId, Set<ItemId>>;
  // Producers that feed an SCC member across the boundary for a non-primary
  // output (a byproduct supply), or whose running consumers draw two or more
  // of their output items. Their rate is fixed by the LP, not by any one
  // item's demand, so they emit once as a shared replica at full LP rate
  // (AP-shared discipline) and their inputs are walked once. Stops a byproduct
  // demand from minting extra per-consumer copies and re-walking the
  // producer's input chain.
  readonly byproductSharedSources: Set<RecipeId>;

  // Worklists.
  readonly stack: Frame[];
  readonly boundaryEdges: BoundaryEdge[];
};

// A work item for the iterative walk: process the inputs of `consumerId`,
// treating `consumerReplicaId` as the consumer's representative replica.
// Non-shared producers reached from here inherit `blueprintGroupId` and extend
// `consumerPath`. `consumerRate` is this replica's per-replica execution rate,
// so the upstream traversal scales by this replica's share rather than the
// recipe's global rate (which sums across every consumer).
type Frame = {
  consumerId: RecipeId;
  consumerReplicaId: ReplicaId;
  consumerRate: Fraction;
  blueprintGroupId: GroupId;
  consumerPath: ReplicaId[];
};

// A boundary edge found while emitting an SCC. Processed after each SCC
// emission so the iterative walk stays flat.
type BoundaryEdge = {
  producerId: RecipeId;
  producerItem: string;
  consumerId: RecipeId;
  consumerReplicaId: ReplicaId;
  consumerRate: Fraction;
  consumerGroupId: GroupId;
  consumerPath: ReplicaId[];
};

function createReplicateState(args: {
  g: RecipeGraph;
  articulation: Set<RecipeId>;
  rates: Map<RecipeId, Fraction>;
  condensation: Condensation;
  targets: ReadonlyArray<ItemTarget>;
  augmented?: Set<RecipeId>;
  boundaryShare?: ReadonlyMap<ItemId, Fraction>;
  deficit?: ReadonlyMap<ItemId, Fraction>;
}): ReplicateState {
  const sccById = new Map<SccId, Condensation["sccs"][number]>();
  for (const s of args.condensation.sccs) sccById.set(s.id, s);

  // Per target item, the graph producers of the item with a positive LP rate:
  // the recipes the LP actually chose to cover the item's net-export demand.
  // These are the walk seeds, and the inverse map records which target items
  // each producer emits (the synthetic target-output roles the
  // looper/deliverer decision reads).
  const producersByTargetItem = new Map<ItemId, RecipeId[]>();
  const targetItemsByRecipe = new Map<RecipeId, Set<ItemId>>();
  for (const t of args.targets) {
    if (producersByTargetItem.has(t.itemId)) continue;
    const producers: RecipeId[] = [];
    for (const [rid, r] of args.g.nodes) {
      if (!r.out.some((o) => o.item === t.itemId)) continue;
      const rate = args.rates.get(rid);
      if (!rate || rate.compare(0) <= 0) continue;
      producers.push(rid);
      let items = targetItemsByRecipe.get(rid);
      if (!items) {
        items = new Set<ItemId>();
        targetItemsByRecipe.set(rid, items);
      }
      items.add(t.itemId);
    }
    producersByTargetItem.set(t.itemId, producers);
  }

  // Precompute the byproduct-supplier set so dispatch is order-independent:
  // every reach of such a producer (primary path or boundary) shares the one
  // replica. A producer qualifies when it feeds a multi-member SCC member across
  // the boundary for an item that is not its own primary output.
  //
  // Membership controls dispatch for EVERY reach of the producer, including a
  // non-byproduct edge to a non-SCC consumer. That holds only because the LP
  // fixes the producer's rate globally, so emitting once at full LP rate yields
  // the same replica and rate that per-consumer scaling would in the
  // single-producer case.
  const byproductSharedSources = new Set<RecipeId>();
  for (const s of args.condensation.sccs) {
    if (s.recipeIds.length <= 1) continue;
    const members = new Set(s.recipeIds);
    for (const memberId of s.recipeIds) {
      for (const e of args.g.incoming.get(memberId) ?? []) {
        if (members.has(e.source)) continue;
        const producer = args.g.nodes.get(e.source);
        const primaryOut = producer?.out[0]?.item;
        if (primaryOut !== undefined && e.item !== primaryOut) {
          byproductSharedSources.add(e.source);
        }
      }
    }
  }
  // A producer whose running consumers draw two or more of its output items is
  // shared the same way, SCC or not. The per-consumer mint sizes one replica
  // per reach from that item's demand alone, so the copies together would run
  // it above its LP rate, each shipping one co-product while the other
  // dangles.
  const isRunning = (rid: RecipeId): boolean =>
    (args.rates.get(rid)?.compare(0) ?? 0) > 0;
  for (const [rid, edges] of args.g.outgoing) {
    if (!isRunning(rid)) {
      continue;
    }
    const drawnItems = new Set<ItemId>();
    for (const e of edges) {
      if (isRunning(e.target)) {
        drawnItems.add(e.item);
      }
    }
    if (drawnItems.size >= 2) {
      byproductSharedSources.add(rid);
    }
  }

  return {
    g: args.g,
    articulation: args.articulation,
    rates: args.rates,
    condensation: args.condensation,
    targets: args.targets,
    augmented: args.augmented ?? new Set<RecipeId>(),
    boundaryShare: args.boundaryShare ?? new Map<ItemId, Fraction>(),
    deficit: args.deficit ?? new Map<ItemId, Fraction>(),
    replicas: [],
    supplyShares: new Map(),
    nextId: 0,
    sccCreated: new Set(),
    apShared: new Map(),
    byproductShared: new Map(),
    targetSeeded: new Map(),
    targetDraw: new Map(),
    sccById,
    producersByTargetItem,
    targetItemsByRecipe,
    byproductSharedSources,
    stack: [],
    boundaryEdges: [],
  };
}

function newReplicaId(state: ReplicateState, prefix: string): ReplicaId {
  return `${prefix}#${state.nextId++}`;
}

/**
 * Maps a replica id to the logical node id built from it, swapping the `#`
 * counter separator newReplicaId mints for `~`. Pure and total: an id with no
 * `#` comes back unchanged, and the mapping is injective over minted ids as
 * long as no recipe id contains `~`.
 *
 * This lives here, and callers must call it rather than re-implement it,
 * because three stages have to produce byte-identical strings for the same
 * replica: assemble mints LogicalRecipeNode.id and the edge endpoints,
 * materialize rebuilds machine vertex ids from those logical node ids, and the
 * edge-rate allocator matches a logical-edge endpoint STRING back to its
 * replica by equality. A divergence between them does not throw - the match
 * just fails and edge rates are silently dropped.
 *
 * The output is a within-pass identifier, not a wire format (plans persist as
 * targets and overrides; node ids are recomputed every render), but fixtures
 * and the render corpus golden pin it, so treat the grammar as stable.
 */
export function logicalNodeIdForReplica(replicaId: ReplicaId): string {
  return replicaId.replace(/#/g, "~");
}

// Accumulate one committed-flow record (items/s) into supplyShares.
function recordSupplyShare(
  state: ReplicateState,
  producerId: RecipeId,
  consumerId: RecipeId,
  item: string,
  flow: Fraction,
): void {
  const key = supplyShareKey(producerId, consumerId, item);
  state.supplyShares.set(
    key,
    (state.supplyShares.get(key) ?? new Fraction(0)).add(flow),
  );
}

// Record a shared producer's committed flow to one consumer reach: the
// consumer's split rate times its in-stoich of the item. Skips defensively
// when the consumer has no matching in-stoich (splitConsumerDemand only emits
// matching edges, so this is unreachable on the walk paths that call it).
function recordConsumerSupply(
  state: ReplicateState,
  producerId: RecipeId,
  consumerId: RecipeId,
  item: string,
  consumerRate: Fraction,
  consumerRecipe: Recipe,
): void {
  const inQty = consumerRecipe.in.find((x) => x.item === item)?.qty;
  if (inQty === undefined) return;
  recordSupplyShare(
    state,
    producerId,
    consumerId,
    item,
    consumerRate.mul(new Fraction(inQty)),
  );
}

function isInScc(state: ReplicateState, rid: RecipeId): boolean {
  const sccId = state.condensation.sccOfRecipe.get(rid);
  if (sccId === undefined) return false;
  const scc = state.sccById.get(sccId);
  return !!scc && scc.recipeIds.length > 1;
}

function sccIdOf(state: ReplicateState, rid: RecipeId): SccId {
  return state.condensation.sccOfRecipe.get(rid)!;
}

// ---------------------------------------------------------------------------
// splitConsumerDemand: proportional per-producer demand split
// ---------------------------------------------------------------------------

// Split a consumer's per-input demand across each input item's producers by LP
// rate share. For each input item, candidate producer edges are weighted by
// (producer rate * produced qty); each producer gets that fraction of
// `consumerRate`. One producer takes the full rate (share 1); multiple
// producers divide it instead of each being sized to the full demand. Both the
// normal stack walk (all incoming edges) and the SCC boundary walk (external
// incoming only) route through this, so the boundary path no longer
// over-produces a multi-producer input.
//
// `targetDraw` deducts a seeded-target producer's declared draw (production
// of THIS item claimed by the target output product, keyed per (recipe, item))
// from its split weight, so co-producing siblings carry the residual demand at
// full LP rate instead of a proportional share that would leave the item
// under-produced. A draw on one of the producer's OTHER output items never
// touches this item's weight.
//
// `intraSupplyByItem` (flow units per input item) is demand already covered
// by intra-SCC producers over the torn arc. It converts to rate units via the
// input qty and is deducted from `consumerRate` per item, clamped at zero, so
// external candidates cover only the demand the loop does not supply.
//
// `boundaryShare` (boundaryResidualShare) scales each input item's demand by
// the fraction in-graph producers cover when the LP drew part of the item's
// consumption from a finite boundary cap. Missing entries default to share 1.
// Applied before the intra deduction, so producers are minted at the residual
// rate the LP actually assigned them.
export function splitConsumerDemand(
  nodes: Map<RecipeId, Recipe>,
  rates: Map<RecipeId, Fraction>,
  consumer: Recipe,
  candidateEdges: ReadonlyArray<RecipeEdge>,
  consumerRate: Fraction,
  targetDraw?: ReadonlyMap<RecipeId, ReadonlyMap<string, Fraction>>,
  intraSupplyByItem?: ReadonlyMap<string, Fraction>,
  boundaryShare?: ReadonlyMap<string, Fraction>,
): Array<{ edge: RecipeEdge; consumerRate: Fraction }> {
  const out: Array<{ edge: RecipeEdge; consumerRate: Fraction }> = [];
  for (const inItem of consumer.in) {
    const matching = candidateEdges.filter((e) => e.item === inItem.item);
    if (matching.length === 0) continue;

    // Net out the boundary-served fraction first: in-graph producers cover
    // only share * demand; the rest arrives via the boundary input product.
    let itemRate = consumerRate;
    const share = boundaryShare?.get(inItem.item);
    if (share !== undefined) {
      itemRate = itemRate.mul(share);
      if (itemRate.equals(0)) continue;
    }

    // Net out the intra-SCC supply of this item before splitting: external
    // producers cover memberDemand minus the torn-arc share, never the
    // consumer's full rate. Fully-covered items emit no frame at all.
    const intra = intraSupplyByItem?.get(inItem.item);
    if (intra !== undefined && inItem.qty > 0) {
      itemRate = itemRate.sub(intra.div(new Fraction(inItem.qty)));
      if (itemRate.compare(0) < 0) itemRate = new Fraction(0);
    }
    if (itemRate.equals(0)) continue;

    // Weight each producer by its produced flow (rate * out qty); its share of
    // the consumer's demand is its weight over the per-item total.
    let total = new Fraction(0);
    const contribs: Array<{ edge: RecipeEdge; contrib: Fraction }> = [];
    for (const e of matching) {
      const producer = nodes.get(e.source);
      const outQty = producer?.out.find((o) => o.item === e.item)?.qty ?? 0;
      const rate = rates.get(e.source) ?? new Fraction(0);
      let contrib = rate.mul(outQty);
      // A seeded-target producer keeps its full LP rate (the targetSeeded pin
      // in processProducer), and its declared draw of THIS item claims that
      // production first. Weight it by the remainder only, so co-producing
      // siblings carry the residual demand at full rate instead of a
      // proportional share that leaves the item under-produced.
      const draw = targetDraw?.get(e.source)?.get(e.item);
      if (draw !== undefined) {
        const avail = contrib.sub(draw);
        contrib = avail.compare(0) > 0 ? avail : new Fraction(0);
      }
      contribs.push({ edge: e, contrib });
      total = total.add(contrib);
    }
    if (total.equals(0)) continue;

    for (const { edge, contrib } of contribs) {
      const share = contrib.div(total);
      if (share.equals(0)) continue;
      out.push({ edge, consumerRate: itemRate.mul(share) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// propagateGroups: GroupId derivation
// ---------------------------------------------------------------------------

// A replica's blueprintGroupId follows from how it was reached:
//   - SCC member  -> `scc:${sid}`     (every member of one SCC shares a group)
//   - AP-shared   -> `shared:${rid}`  (one shared replica per AP recipe)
//   - Target seed -> `target:${rid}`  (a per-target tree)
//   - Non-shared  -> inherits the consumer's group (a per-consumer tree)
// One function so the grouping policy is auditable in one place.
type GroupRole =
  | { kind: "scc"; sccId: SccId }
  | { kind: "apShared"; recipeId: RecipeId }
  | { kind: "target"; recipeId: RecipeId }
  | { kind: "inherit"; consumerGroupId: GroupId };

function propagateGroups(role: GroupRole): GroupId {
  switch (role.kind) {
    case "scc":
      return `scc:${role.sccId}`;
    case "apShared":
      return `shared:${role.recipeId}`;
    case "target":
      return `target:${role.recipeId}`;
    case "inherit":
      return role.consumerGroupId;
  }
}

// ---------------------------------------------------------------------------
// assignSplitRoles: the looper/deliverer decision
// ---------------------------------------------------------------------------

// A pure decision: given an SCC member's outgoing edges already classified into
// intra-SCC and cross-boundary roles (plus whether the member is a user
// target), decide whether to emit ONE replica (single role) or TWO (a looper
// and a deliverer). On a split it returns the per-role execution rates and the
// outgoingEdgeFilter sets for building those replicas.
//
// The split balances on one "split-driving" output item: one the recipe both
// feeds intra-SCC and ships cross-boundary. Each entry of targetOutItems adds
// a synthetic cross consumer on that produced item, so a targeted output
// (primary or co-product) can be split-driving. The recipe's own execution
// rate, its primary output (the count==0 fallback balance item when nothing is
// split-driving) and its per-item produced quantities all come off its member
// record. The >=2 split-driving case (a co-product role-split) is deferred and
// guarded by a dev-only assertion.
//
// Mass-balance contract: on a `split`, looperRate + delivererRate equals the
// recipe's execution rate (apart from a defensive negative-cross clamp the
// exact-rational solver makes unreachable in practice).
//
// Pure on purpose. The role classification is the load-bearing part and the
// highest-value thing to test in isolation. The caller owns the RecipeGraph
// and flattens the SCC's members into plain records, so no graph access lives
// here and tests can drive it with hand-built records.
type RoleEdge = { item: string; target: RecipeId };

// An SCC member as the role decision needs it: its LP execution rate plus its
// stoichiometry. Flat and graph-free so the decision can derive the SCC's
// apportionment itself.
type SccMemberRecipe = {
  id: RecipeId;
  rate: Fraction;
  in: ReadonlyArray<Stoich>;
  out: ReadonlyArray<Stoich>;
};

// An intra-SCC outgoing edge with its consumer's per-edge stoichiometry
// resolved. ensureSccReplicas multiplies `consumerRate * consumerInQty` per
// edge to apportion the producing member's intra supply across its intra
// consumers; an edge with no resolvable consumer carries zero stoichiometry
// and so draws nothing. The role decision reads only item and target.
export type ResolvedIntraEdge = {
  item: string;
  target: RecipeId;
  consumerRate: Fraction;
  consumerInQty: number;
};

type SplitDecision =
  | { kind: "single" }
  | {
      kind: "split";
      looperRate: Fraction;
      delivererRate: Fraction;
      looperFilter: Set<string>;
      delivererFilter: Set<string>;
    };

// Per intra-SCC item, the total demand from intra consumers (each consumer
// counted once) and the total produced flow from intra producers (zero-rate
// members contribute zero and self-cancel). When an item has >= 2 live intra
// producers, each producer must be billed only its produced-flow share of the
// consumers' demand, not every producer the consumer's whole demand (which
// drove each producer's cross flow negative, zeroed every deliverer, and
// starved the cross consumer). This mirrors the produced-flow weighting
// splitConsumerDemand already uses for the boundary split.
function sccApportionment(members: ReadonlyArray<SccMemberRecipe>): {
  intraDemandByItem: Map<string, Fraction>;
  intraProdByItem: Map<string, Fraction>;
} {
  const intraDemandByItem = new Map<string, Fraction>();
  const intraProdByItem = new Map<string, Fraction>();
  // Items produced by some member (so consumer demand for them is
  // intra-supplied, not boundary-supplied).
  const intraProducedItems = new Set<string>();
  for (const m of members) {
    for (const o of m.out) {
      intraProducedItems.add(o.item);
      intraProdByItem.set(
        o.item,
        (intraProdByItem.get(o.item) ?? new Fraction(0)).add(
          m.rate.mul(new Fraction(o.qty)),
        ),
      );
    }
  }

  // Each member's demand for an intra-produced input, counted once per
  // (consumer, item) regardless of how many producers feed it.
  for (const m of members) {
    for (const inItem of m.in) {
      if (!intraProducedItems.has(inItem.item)) continue;
      intraDemandByItem.set(
        inItem.item,
        (intraDemandByItem.get(inItem.item) ?? new Fraction(0)).add(
          m.rate.mul(new Fraction(inItem.qty)),
        ),
      );
    }
  }
  return { intraDemandByItem, intraProdByItem };
}

export function assignSplitRoles(args: {
  // The member being decided. Absent from `members` (a malformed SCC) it
  // reads as a rate-0 recipe with no outputs, which never splits.
  recipeId: RecipeId;
  // Every member of the recipe's SCC, the recipe itself included. The
  // apportionment below is derived from them, so no caller can hand in a
  // billing rule production never takes.
  members: ReadonlyArray<SccMemberRecipe>;
  intraEdges: ReadonlyArray<RoleEdge>;
  crossEdges: ReadonlyArray<RoleEdge>;
  // Produced items of this recipe that are declared target items; each acts
  // as a synthetic cross-boundary consumer (the target output unit).
  targetOutItems: ReadonlySet<string>;
}): SplitDecision {
  const { recipeId, members, intraEdges, crossEdges, targetOutItems } = args;
  const self = members.find((m) => m.id === recipeId);
  const recipeRate = self?.rate ?? new Fraction(0);
  // recipe.out[0].item, or "" when the recipe has no outputs.
  const primaryOutItem = self?.out[0]?.item ?? "";
  const outQtys = new Map<string, number>();
  for (const o of self?.out ?? []) outQtys.set(o.item, o.qty);
  const { intraDemandByItem, intraProdByItem } = sccApportionment(members);
  const shouldSplit =
    intraEdges.length > 0 &&
    (crossEdges.length > 0 || targetOutItems.size > 0) &&
    recipeRate.compare(0) > 0;
  if (!shouldSplit) return { kind: "single" };

  // Balance the looper/deliverer split PER OUTPUT ITEM, not over the lumped flow
  // of every outgoing edge. Otherwise a co-product recipe whose intra edges
  // include a secondary output would have that secondary's intra flow wrongly
  // subtracted from the primary's produced flow, collapsing the primary cross
  // flow to 0 and zeroing the deliverer.
  //
  // An output item is "split-driving" iff it has at least one intra consumer
  // AND at least one cross consumer. The synthetic target-output role counts as
  // a cross consumer on each targeted output item. The >=2 split-driving case
  // (deferred co-product role-split) is unreached by any current plan.
  const intraItems = new Set(intraEdges.map((e) => e.item));
  const crossItems = new Set(crossEdges.map((e) => e.item));
  for (const it of targetOutItems) crossItems.add(it);
  const drivingItems = [...intraItems].filter((i) => crossItems.has(i));

  if (drivingItems.length >= 2) {
    if (import.meta.env.DEV) {
      throw new Error(
        `assignSplitRoles: recipe producing "${primaryOutItem}" has ${drivingItems.length} ` +
          `split-driving output items [${drivingItems.join(", ")}]; the co-product ` +
          `role-split (decision STC-0007) is deferred and only a single split-driving ` +
          `item is supported.`,
      );
    }
    // Production fallback only (assertion tree-shaken in prod): the DEV
    // assertion is the real guard, so this never fires there. Pick one driving
    // item below deterministically so mass balance still holds without crashing.
  }

  // Pick the item to balance on:
  // - count>=1: a split-driving item. Prefer primaryOutItem when it is itself
  //   split-driving; else take the first driving item (deterministic, reached
  //   only in the DEV-asserted >=2 fallback above).
  // - count==0 (no split-driving item, but shouldSplit still held): fall back to
  //   primaryOutItem and balance its own intra flow against its produced flow.
  const driver = drivingItems.includes(primaryOutItem)
    ? primaryOutItem
    : (drivingItems[0] ?? primaryOutItem);

  // Produced rate of the driver output item.
  const driverOutQty = outQtys.get(driver) ?? 0;
  const producedFlow =
    driverOutQty > 0
      ? recipeRate.mul(new Fraction(driverOutQty))
      : new Fraction(0);
  // Driver item's intra flow = this recipe's SHARE of the intra consumers'
  // demand for the driver, weighted by produced flow across the intra
  // producers. With >= 2 producers of the driver, billing each the consumers'
  // whole demand drove cross flow negative and zeroed every deliverer; the
  // produced-flow share keeps cross flow nonnegative and splits the cross demand
  // across the deliverers in production ratio. The looped demand is capped at the
  // total intra production: when an external producer also feeds the item (intra
  // demand > intra production), the intra producers loop ALL their output and
  // ship none across the boundary, mirroring the min(netProd, demand) cap the
  // boundary split uses. A single intra producer takes a 100% share.
  //
  // No intra production of the driver means no intra flow to loop: that is the
  // count==0 fallback (the primary output has no intra consumer at all) and the
  // zero-qty corner, both of which also have producedFlow 0.
  const itemDemand = intraDemandByItem.get(driver) ?? new Fraction(0);
  const itemProd = intraProdByItem.get(driver) ?? new Fraction(0);
  const intraFlow =
    itemProd.compare(0) > 0
      ? (itemDemand.compare(itemProd) < 0 ? itemDemand : itemProd)
          .mul(producedFlow)
          .div(itemProd)
      : new Fraction(0);
  // cross-flow is the driver's produced flow minus its intra flow, covering
  // both its graph-cross edges and the synthetic target output. The SCC linear
  // solve guarantees produced == intra + cross for the driver.
  let crossFlow = producedFlow.sub(intraFlow);
  // Nonnegative by construction: looped <= itemProd, so intraFlow never exceeds
  // producedFlow. The clamp stays as a cheap guard on that arithmetic; it has no
  // reachable input now that every caller apportions.
  if (crossFlow.compare(0) < 0) crossFlow = new Fraction(0);
  const totalFlow = intraFlow.add(crossFlow);

  const looperRate = totalFlow.equals(0)
    ? new Fraction(0)
    : recipeRate.mul(intraFlow).div(totalFlow);
  const delivererRate = recipeRate.sub(looperRate);

  // Filters are built in two passes, keyed by output item:
  //   - DRIVER item: keep the intra/cross split (intra edges -> looper, cross
  //     edges -> deliverer). The driver's intra consumers map to the loop
  //     fraction and its cross consumers to the ship fraction of the SAME item,
  //     so the split is rate-correct and preserves every currently-clean plan.
  //   - NON-DRIVER (co-product) items: route ALL of the item's edges (intra and
  //     cross) to EVERY live split role (the looper when looperRate>0 and the
  //     deliverer when delivererRate>0). Both sibling stamps physically
  //     co-produce the item at their own execution rate, so each must carry a
  //     logical edge for its share; assigning the edge to only one role drops the
  //     other sibling's production off the graph and over-bills the wired sibling
  //     past its own production. computeEdgeRates splits each consumer's demand
  //     across its inbound edges by producer output share, so fanning to both
  //     never over-feeds. This mirrors the per-consumer producer fan to every
  //     live split sibling in assembleLogicalGraph and deriveReplicaEdges.
  const looperFilter = new Set<string>();
  const delivererFilter = new Set<string>();
  // liveFilters holds every live role's filter, so non-driver (co-product) edges
  // fan to all live split siblings. Under the shouldSplit gate at least one role
  // rate is positive, so liveFilters is non-empty.
  const liveFilters: Set<string>[] = [];
  if (looperRate.compare(0) > 0) liveFilters.push(looperFilter);
  if (delivererRate.compare(0) > 0) liveFilters.push(delivererFilter);
  for (const ie of intraEdges) {
    if (ie.item === driver) {
      looperFilter.add(outgoingEdgeKey(ie.item, ie.target));
    } else {
      for (const f of liveFilters) f.add(outgoingEdgeKey(ie.item, ie.target));
    }
  }
  for (const ce of crossEdges) {
    if (ce.item === driver) {
      delivererFilter.add(outgoingEdgeKey(ce.item, ce.target));
    } else {
      for (const f of liveFilters) f.add(outgoingEdgeKey(ce.item, ce.target));
    }
  }
  // When targetOutItems is non-empty with no cross edges, delivererFilter ends
  // up empty.
  // The deliverer still owns the target-output role; the boundary-products pass
  // routes the target edge off this replica's stamps on its own.
  return {
    kind: "split",
    looperRate,
    delivererRate,
    looperFilter,
    delivererFilter,
  };
}

// ---------------------------------------------------------------------------
// ensureSccReplicas: per-SCC emission
// ---------------------------------------------------------------------------

// Emits an SCC's shared replicas once. Idempotent: a second call for the same
// SCC returns without emitting, and callers read the replicas back off
// state.replicas through the recipeId index rather than a returned map.
//
// When an SCC member has both an intra-SCC outgoing edge and a cross-boundary
// one (or is itself a target, so the boundary-products pass synthesizes a
// target output edge from its stamps), assignSplitRoles returns a split and this
// emits two replicas with distinct ids: a "looper" carrying the intra-SCC role
// and a "deliverer" carrying the cross-boundary role. Each replica's
// outgoingEdgeFilter scopes its edge fan-out to its role's edges. The returned
// local map below holds one replica id per recipe (the canonical
// "inputs-consumer": the positive-rate role, i.e. the looper when
// looperRate > 0, else the deliverer) and frames the boundary edges with it;
// the second split replica goes into the replicas array as its own entry so
// assembleLogicalGraph and deriveReplicaEdges find it through the recipeId
// index.
function ensureSccReplicas(state: ReplicateState, sid: SccId): void {
  if (state.sccCreated.has(sid)) return;
  const scc = state.sccById.get(sid)!;
  const groupId = propagateGroups({ kind: "scc", sccId: sid });
  const members = new Set(scc.recipeIds);
  const map = new Map<RecipeId, ReplicaId>();
  // Intra-SCC supply per (consumer member, item), in flow units. Filled while
  // walking each member's resolved intra edges below; the boundary recursion
  // hands it to splitConsumerDemand so external producers are minted net of
  // what the loop already supplies over the torn arc.
  const intraSupplyByMember = new Map<RecipeId, Map<string, Fraction>>();

  // The SCC flattened into plain records: assignSplitRoles derives the intra
  // demand and production apportionment from them, so it needs no graph.
  const memberRecipes: SccMemberRecipe[] = scc.recipeIds.map((rid) => {
    const node = state.g.nodes.get(rid);
    return {
      id: rid,
      rate: state.rates.get(rid) ?? new Fraction(0),
      in: node?.in ?? [],
      out: node?.out ?? [],
    };
  });

  for (const rid of scc.recipeIds) {
    // Split the recipe's outgoing edges into intra-SCC and cross-boundary roles.
    // Intra edges resolve their consumer's per-edge rate and in-qty here, for
    // the intra-supply apportionment further down. The target-output role is a
    // virtual cross-boundary signal that fires when this recipe is a
    // user-declared target (the boundary-products pass later synthesizes a
    // target output edge from its stamps). An edge whose consumer can't be
    // resolved (missing node or no matching in-stoich) is emitted with zero
    // stoichiometry, so the looperFilter still gets the edge key while the
    // supply loop sees a zero contribution - identical to the earlier
    // null-skip-but-always-include-in-filter behavior.
    const intraEdges: ResolvedIntraEdge[] = [];
    const crossEdges: RoleEdge[] = [];
    for (const e of state.g.outgoing.get(rid) ?? []) {
      if (members.has(e.target)) {
        const consumer = state.g.nodes.get(e.target);
        const inStoich = consumer?.in.find((s) => s.item === e.item);
        intraEdges.push({
          item: e.item,
          target: e.target,
          consumerRate:
            consumer && inStoich
              ? (state.rates.get(e.target) ?? new Fraction(0))
              : new Fraction(0),
          consumerInQty: inStoich?.qty ?? 0,
        });
      } else {
        crossEdges.push({ item: e.item, target: e.target });
      }
    }
    const targetOutItems = state.targetItemsByRecipe.get(rid) ?? EMPTY_ITEM_SET;
    const recipeRate = state.rates.get(rid) ?? new Fraction(0);
    const recipe = state.g.nodes.get(rid);
    const outQtys = new Map<string, number>();
    for (const o of recipe?.out ?? []) outQtys.set(o.item, o.qty);
    // Accumulate this member's intra supply to its intra consumers. An item's
    // available intra flow is the member's production net of its declared
    // target draw (the target output claims production first, mirroring the
    // splitConsumerDemand weight deduction), capped by the intra consumers'
    // total demand; multiple intra consumers split it in proportion to their
    // demand. Demand-less items contribute nothing.
    // Output shipped cross-boundary is not subtracted here: the split model
    // feeds intra consumers first (mirroring assignSplitRoles' intraFlow), so
    // cross flow is the remainder after intra demand, never a prior claim.
    const intraEdgesByItem = new Map<string, ResolvedIntraEdge[]>();
    for (const ie of intraEdges) {
      const arr = intraEdgesByItem.get(ie.item) ?? [];
      arr.push(ie);
      intraEdgesByItem.set(ie.item, arr);
    }
    for (const [item, ies] of intraEdgesByItem) {
      let totalDemand = new Fraction(0);
      for (const ie of ies) {
        totalDemand = totalDemand.add(
          ie.consumerRate.mul(new Fraction(ie.consumerInQty)),
        );
      }
      if (totalDemand.compare(0) <= 0) continue;
      let netProd = recipeRate.mul(new Fraction(outQtys.get(item) ?? 0));
      const draw = state.targetDraw.get(rid)?.get(item);
      if (draw !== undefined) {
        netProd = netProd.sub(draw);
        if (netProd.compare(0) < 0) netProd = new Fraction(0);
      }
      const avail = netProd.compare(totalDemand) < 0 ? netProd : totalDemand;
      if (avail.compare(0) <= 0) continue;
      for (const ie of ies) {
        const share = ie.consumerRate
          .mul(new Fraction(ie.consumerInQty))
          .div(totalDemand);
        const perItem =
          intraSupplyByMember.get(ie.target) ?? new Map<string, Fraction>();
        perItem.set(
          item,
          (perItem.get(item) ?? new Fraction(0)).add(avail.mul(share)),
        );
        intraSupplyByMember.set(ie.target, perItem);
        // The intra apportionment is also this member's committed supply to
        // the consumer; record it so computeEdgeRates weights the member's
        // edge by the committed flow instead of its full production.
        recordSupplyShare(state, rid, ie.target, item, avail.mul(share));
      }
    }
    const decision = assignSplitRoles({
      recipeId: rid,
      members: memberRecipes,
      intraEdges,
      crossEdges,
      targetOutItems,
    });

    if (decision.kind === "single") {
      // Single role: emit one replica that owns all of the outgoing edges.
      const rep: Replica = {
        id: newReplicaId(state, `r:${rid}`),
        recipeId: rid,
        executionRate: recipeRate,
        consumerPath: [],
        blueprintGroupId: groupId,
        sharedAtArticulation: true,
      };
      state.replicas.push(rep);
      map.set(rid, rep.id);
      continue;
    }

    // Split role: emit a looper and a deliverer with proportional rates.
    const looper: Replica = {
      id: newReplicaId(state, `r:${rid}`),
      recipeId: rid,
      executionRate: decision.looperRate,
      consumerPath: [],
      blueprintGroupId: groupId,
      sharedAtArticulation: true,
      outgoingEdgeFilter: decision.looperFilter,
    };
    state.replicas.push(looper);
    const deliverer: Replica = {
      id: newReplicaId(state, `r:${rid}`),
      recipeId: rid,
      executionRate: decision.delivererRate,
      consumerPath: [],
      blueprintGroupId: groupId,
      sharedAtArticulation: true,
      outgoingEdgeFilter: decision.delivererFilter,
    };
    state.replicas.push(deliverer);
    // The canonical inputs-consumer is the positive-rate role; the boundary
    // -edge frames below use it to walk upstream, and the multiplier pass drops
    // zero-rate stamps, so a zero-rate canonical would leave every boundary
    // -minted producer pointing at a dropped stamp. The looper keeps the role
    // whenever its rate is positive (bit-identical to the old unconditional
    // pick when looperRate > 0); the deliverer branch is NEW behavior for the
    // looperRate == 0 case, where it carries the whole recipeRate > 0
    // (mass-balance contract of assignSplitRoles), always survives, and
    // avoids the forced reroute in assemble.ts. The
    // other split replica is still its own entry, and assembleLogicalGraph
    // picks it up through the recipeId index.
    map.set(rid, decision.looperRate.compare(0) > 0 ? looper.id : deliverer.id);
  }

  state.sccCreated.add(sid);

  // Queue the boundary-input recursion: for each member, split its demand across
  // the EXTERNAL producers of each input item (sources outside this SCC) by LP
  // rate share, then enqueue one frame per producer. The split keeps a member fed
  // by a multi-producer input from over-producing: each external producer gets
  // its share, not the full rate. Intra-SCC producers are served by the
  // looper/deliverer split above and excluded from the boundary frames.
  // Demand already supplied intra-SCC (the torn-arc share, accumulated above)
  // is deducted per item, so an external producer of a dual-fed input covers
  // only the residual demand.
  for (const memberId of scc.recipeIds) {
    const memberReplicaId = map.get(memberId)!;
    const memberNode = state.g.nodes.get(memberId);
    if (!memberNode) continue;
    const memberRate = state.rates.get(memberId) ?? new Fraction(0);
    const external = (state.g.incoming.get(memberId) ?? []).filter(
      (e) => !members.has(e.source),
    );
    for (const { edge, consumerRate } of splitConsumerDemand(
      state.g.nodes,
      state.rates,
      memberNode,
      external,
      memberRate,
      state.targetDraw,
      intraSupplyByMember.get(memberId),
      state.boundaryShare,
    )) {
      state.boundaryEdges.push({
        producerId: edge.source,
        producerItem: edge.item,
        consumerId: memberId,
        consumerReplicaId: memberReplicaId,
        consumerRate,
        consumerGroupId: groupId,
        consumerPath: [],
      });
    }
  }
}

// ---------------------------------------------------------------------------
// processProducer: per-edge producer dispatch (private helper of walkFromTargets)
// ---------------------------------------------------------------------------

// Handles one (producer, consumer, item) edge, called once per traversed edge by
// walkFromTargets. Not a public seam: it owns the four producer cases and their
// state mutations, and sits above walkFromTargets so top-to-bottom reading
// matches call order. Dispatch order: SCC, AP, byproduct-shared, non-shared.
//
// The four cases:
//   - SCC member: hand off to ensureSccReplicas for lazy emission; it enqueues
//                 boundary edges as needed.
//   - AP-shared:  emit one shared replica on first reach and push one upstream
//                 frame.
//   - Byproduct-shared: supplies a multi-member SCC member across the boundary
//                 via a non-primary output, or has two or more output items
//                 drawn in-plan. Emit one shared replica at full LP rate and
//                 push one upstream frame, like the AP-shared branch.
//   - Non-shared: emit a per-consumer replica scaled by this consumer's share,
//                 then push an upstream frame inheriting the consumer's group.
//
// Every SHARED branch (seeded target, SCC, AP, byproduct-shared) records the
// consumer's committed flow into supplyShares before its early return, on
// EVERY reach (not only the reach that mints the replica). processProducer
// dispatches exactly one branch per call (guard order: targetSeeded, SCC, AP,
// byproductShared, per-consumer), so each reach records exactly once; a recipe
// MAY appear in several caches (a target that is also a byproduct-shared
// source, an AP that is also a byproduct source) and the first-firing guard
// wins. The per-consumer branch records nothing: its replica's
// executionRate * outQty already IS its committed supply.
function processProducer(
  state: ReplicateState,
  args: {
    producerId: RecipeId;
    producerItem: string;
    consumerId: RecipeId;
    consumerReplicaId: ReplicaId;
    consumerRate: Fraction;
    consumerGroupId: GroupId;
    consumerPath: ReplicaId[];
  },
): void {
  const {
    producerId,
    producerItem,
    consumerId,
    consumerReplicaId,
    consumerRate,
    consumerGroupId,
    consumerPath,
  } = args;
  const consumerRecipe = state.g.nodes.get(consumerId);
  const producerRecipe = state.g.nodes.get(producerId);
  if (!consumerRecipe || !producerRecipe) return;

  // Seeded-target producer: this recipe is also a target, already materialized
  // once at the full LP rate (which covers its own target output plus every
  // internal consumer). Reuse that replica and mark it shared so
  // assembleLogicalGraph fans its output to this consumer too, instead of minting
  // a second copy that would double-produce the item and spill the leftover as a
  // phantom surplus. Covers a target that is also an articulation point or a
  // plain per-consumer producer; the byproduct-shared overlap is deduped at seed.
  const seededTarget = state.targetSeeded.get(producerId);
  if (seededTarget) {
    seededTarget.sharedAtArticulation = true;
    recordConsumerSupply(
      state,
      producerId,
      consumerId,
      producerItem,
      consumerRate,
      consumerRecipe,
    );
    return;
  }

  // SCC producer: emit the shared SCC member replicas lazily. No per-consumer
  // recursion into individual members; ensureSccReplicas queues the boundary
  // edges.
  if (isInScc(state, producerId)) {
    recordConsumerSupply(
      state,
      producerId,
      consumerId,
      producerItem,
      consumerRate,
      consumerRecipe,
    );
    const sid = sccIdOf(state, producerId);
    if (!state.sccCreated.has(sid)) {
      ensureSccReplicas(state, sid);
    }
    return;
  }

  // Articulation-point producer: emit one shared replica, then walk its inputs
  // once.
  if (state.articulation.has(producerId)) {
    recordConsumerSupply(
      state,
      producerId,
      consumerId,
      producerItem,
      consumerRate,
      consumerRecipe,
    );
    let shared = state.apShared.get(producerId);
    if (!shared) {
      const sharedRate = state.rates.get(producerId) ?? new Fraction(0);
      const sharedGroupId = propagateGroups({
        kind: "apShared",
        recipeId: producerId,
      });
      shared = {
        id: newReplicaId(state, `r:${producerId}`),
        recipeId: producerId,
        executionRate: sharedRate,
        consumerPath: [],
        blueprintGroupId: sharedGroupId,
        sharedAtArticulation: true,
      };
      state.replicas.push(shared);
      state.apShared.set(producerId, shared);
      // Walk upstream from this shared producer once.
      state.stack.push({
        consumerId: producerId,
        consumerReplicaId: shared.id,
        consumerRate: sharedRate,
        blueprintGroupId: shared.blueprintGroupId,
        consumerPath: [],
      });
    }
    return;
  }

  // Byproduct-supplier producer: feeds an SCC member across the boundary for a
  // byproduct output, or ships two or more output items in-plan, so its run
  // rate is set by the LP, not by any one item's demand. Emit one shared
  // replica at full LP rate (no
  // outgoingEdgeFilter, so assembleLogicalGraph fans it to every consumer,
  // primary and byproduct alike) and walk its inputs once, like the AP-shared
  // branch. Every reach routes here, so the primary path and the boundary path
  // converge on the one shared replica instead of double-minting per-consumer
  // copies and re-walking its input chain.
  if (state.byproductSharedSources.has(producerId)) {
    recordConsumerSupply(
      state,
      producerId,
      consumerId,
      producerItem,
      consumerRate,
      consumerRecipe,
    );
    let shared = state.byproductShared.get(producerId);
    if (!shared) {
      const sharedRate = state.rates.get(producerId) ?? new Fraction(0);
      // Reuse the apShared group role: both have emit-once shared semantics, and
      // blueprintGroupId is only for grouping (not dispatch), so the resulting
      // `shared:<id>` group id is fine and needs no new GroupRole variant.
      const sharedGroupId = propagateGroups({
        kind: "apShared",
        recipeId: producerId,
      });
      shared = {
        id: newReplicaId(state, `r:${producerId}`),
        recipeId: producerId,
        executionRate: sharedRate,
        consumerPath: [],
        blueprintGroupId: sharedGroupId,
        sharedAtArticulation: true,
      };
      state.replicas.push(shared);
      state.byproductShared.set(producerId, shared);
      state.stack.push({
        consumerId: producerId,
        consumerReplicaId: shared.id,
        consumerRate: sharedRate,
        blueprintGroupId: shared.blueprintGroupId,
        consumerPath: [],
      });
    }
    return;
  }

  // Non-shared producer: a per-consumer replica scaled by this consumer
  // replica's share, not the recipe's global rate.
  //
  // A self-consuming recipe (same item in `in` and `out`) reaches here as its
  // own consumer: it is a singleton SCC, so none of the shared branches above
  // intercept its self-loop edge, and the per-consumer mint below would
  // re-enqueue it forever (the rate scales by inQty/outQty each round and
  // never reaches zero under exact Fractions). Fail loud instead of hanging.
  if (producerId === consumerId) {
    throw new Error(
      `replicate: self-consuming recipe ${producerId} reached the per-consumer branch; singleton self-loop recipes are unsupported`,
    );
  }
  const inItem = consumerRecipe.in.find((x) => x.item === producerItem);
  const outItem = producerRecipe.out.find((x) => x.item === producerItem);
  if (!inItem || !outItem) return;
  // Guard malformed data: a zero/negative/NaN output qty would throw on the
  // divide below, and a producer that emits none of the item mints no replica.
  if (!(outItem.qty > 0)) return;
  const pRate = consumerRate
    .mul(new Fraction(inItem.qty))
    .div(new Fraction(outItem.qty));
  const groupId = propagateGroups({
    kind: "inherit",
    consumerGroupId,
  });
  const rep: Replica = {
    id: newReplicaId(state, `r:${producerId}`),
    recipeId: producerId,
    executionRate: pRate,
    consumerPath: [...consumerPath, consumerReplicaId],
    blueprintGroupId: groupId,
    sharedAtArticulation: false,
  };
  state.replicas.push(rep);
  state.stack.push({
    consumerId: producerId,
    consumerReplicaId: rep.id,
    consumerRate: pRate,
    blueprintGroupId: groupId,
    consumerPath: [...consumerPath, consumerReplicaId],
  });
}

// ---------------------------------------------------------------------------
// walkFromTargets: seed + iterative drain
// ---------------------------------------------------------------------------

// Seed one target-item producer: hand an SCC-resident producer to
// ensureSccReplicas, otherwise mint its full-LP-rate replica and enqueue the
// upstream walk frame. Producers already seeded (shared between target items)
// are skipped: the LP rate already covers the accumulated demand of every
// target item the producer serves, and a second full-rate replica and frame
// would replicate the recipe and its whole upstream cone an extra time.
function seedTargetProducer(state: ReplicateState, recipeId: RecipeId): void {
  if (isInScc(state, recipeId)) {
    const sid = sccIdOf(state, recipeId);
    if (!state.sccCreated.has(sid)) {
      ensureSccReplicas(state, sid);
    }
    // The producer is the SCC member's replica; ensureSccReplicas already
    // queued the boundary-edge work.
    return;
  }
  if (state.targetSeeded.has(recipeId)) return;
  const targetGroupId = propagateGroups({ kind: "target", recipeId });
  const targetRate = state.rates.get(recipeId) ?? new Fraction(0);
  // A target producer can ALSO be a byproduct-shared source: a non-primary
  // output feeds a multi-member SCC across the boundary (e.g. copper_enr is a
  // target producer while its byproduct liquid_sewage feeds the
  // liquid_xiranite loop). Without this guard the producer is seeded here AND
  // minted again by the byproduct-shared branch in processProducer when the
  // SCC boundary reaches it, so its whole upstream chain replicates twice.
  // Emit it once as a shared replica and register it in the byproductShared
  // cache so a later reach reuses it instead of re-walking the chain; the
  // shared flag also fans its byproduct output to every SCC consumer.
  //
  // The byproduct-shared overlap is deduped here so the shared flag is set
  // before the SCC boundary reach. Every OTHER producer-that-is-also-upstream
  // overlap (the producer is an articulation point, or a plain per-consumer
  // producer) is deduped lazily by the targetSeeded guard at the top of
  // processProducer, which reuses this replica and marks it shared on first
  // reach instead of minting a second copy.
  const isByproductShared = state.byproductSharedSources.has(recipeId);
  const rep: Replica = {
    id: newReplicaId(state, `r:${recipeId}`),
    recipeId,
    executionRate: targetRate,
    consumerPath: [],
    blueprintGroupId: targetGroupId,
    sharedAtArticulation: isByproductShared,
  };
  state.replicas.push(rep);
  if (isByproductShared) state.byproductShared.set(recipeId, rep);
  state.targetSeeded.set(recipeId, rep);
  state.stack.push({
    consumerId: recipeId,
    consumerReplicaId: rep.id,
    consumerRate: targetRate,
    blueprintGroupId: targetGroupId,
    consumerPath: [],
  });
}

// Drives the whole replication. Seeds a replica per target-item producer (or
// shares the member's SCC when the producer lives inside one), then drains the
// frame stack and the boundary-edge queue interleaved. Each frame runs its
// consumer's inputs through processProducer.
function walkFromTargets(state: ReplicateState): void {
  // Declared draw per seeded target producer: production claimed by the
  // target output product. Each target item's declared rate is apportioned
  // across the item's positive-rate producers by their share of the item's LP
  // production (a single producer takes the whole draw, matching the old
  // per-recipe behavior). splitConsumerDemand deducts the draw from that
  // producer's weight, matching the full-rate pin the targetSeeded guard
  // applies in processProducer. SCC-resident producers are included too: the
  // looper/deliverer decision rates derive from the SCC flow solve (intra vs
  // cross flow), so a producer whose output is fully looped ships zero across
  // the boundary to non-target consumers. Without the deduct its full LP rate
  // is counted as a split weight there, share-shrinking a co-producing
  // external sibling that must carry the residual demand at its full LP rate.
  // Duplicate item entries accumulate their declared rates.
  //
  // The draw is what the LP delivers: the declared rate less the item's
  // deficit. The LP bills a short item's deficit to its row, not to a
  // consumer, and a draw at the full declared rate would take production the
  // in-plan consumers run on and starve them instead of the target.
  //   copper_jar declared 1/2, deficit 1/8, filter_core eats 1/8 -> draw 3/8
  const declaredByItem = new Map<ItemId, Fraction>();
  for (const t of state.targets) {
    declaredByItem.set(
      t.itemId,
      (declaredByItem.get(t.itemId) ?? new Fraction(0)).add(
        rationalFromString(t.ratePerSec),
      ),
    );
  }
  for (const [itemId, declared] of declaredByItem) {
    const producers = state.producersByTargetItem.get(itemId) ?? [];
    if (producers.length === 0) continue;
    let delivered = declared.sub(state.deficit.get(itemId) ?? 0);
    if (delivered.compare(0) < 0) delivered = new Fraction(0);
    let totalFlow = new Fraction(0);
    const flows = new Map<RecipeId, Fraction>();
    for (const rid of producers) {
      const outQty =
        state.g.nodes.get(rid)?.out.find((o) => o.item === itemId)?.qty ?? 0;
      const flow = (state.rates.get(rid) ?? new Fraction(0)).mul(
        new Fraction(outQty),
      );
      flows.set(rid, flow);
      totalFlow = totalFlow.add(flow);
    }
    if (totalFlow.compare(0) <= 0) continue;
    for (const rid of producers) {
      const share = flows.get(rid)!.div(totalFlow);
      if (share.equals(0)) continue;
      let perItem = state.targetDraw.get(rid);
      if (!perItem) {
        perItem = new Map<ItemId, Fraction>();
        state.targetDraw.set(rid, perItem);
      }
      perItem.set(itemId, delivered.mul(share));
    }
  }

  // Seed the walk: emit a replica per target-item producer (or its SCC group)
  // and enqueue the upstream recursion. Duplicate item entries are deduped
  // here; a producer shared between two target items is deduped by the
  // sccCreated / targetSeeded caches inside seedTargetProducer.
  const seededItems = new Set<ItemId>();
  for (const t of state.targets) {
    if (seededItems.has(t.itemId)) continue;
    seededItems.add(t.itemId);
    for (const recipeId of state.producersByTargetItem.get(t.itemId) ?? []) {
      seedTargetProducer(state, recipeId);
    }
  }

  // Seed augmented LP-support nodes. Each is a disposal absorber the LP runs at
  // a fixed global rate with no target cone reaching it, so it emits once at
  // full LP rate with shared emit-once semantics (apShared group: grouping
  // only, not dispatch). Registering the seed in targetSeeded makes the guard
  // at the top of processProducer reuse it when a chain sibling's frame later
  // reaches it as a producer; without that reuse the feeder double-mints.
  // The seed applies whatever the node's SCC looks like: an augmented node in a
  // cycle is still reached through the targetSeeded guard, never through
  // sccApportionment (the pipeline layer asserts that outcome). A seed can
  // also be in byproductSharedSources (an absorber whose running consumers
  // draw two of its outputs), but unlike the target loop it needs no dedup
  // against the byproduct-shared cache: the seed is already a shared replica
  // at full LP rate, and the targetSeeded guard in processProducer runs before
  // the byproduct-shared branch, so every later reach reuses it.
  for (const recipeId of state.augmented) {
    if (!state.g.nodes.has(recipeId)) continue;
    // Disjoint from the target-producer seeds by construction (augmentation
    // only adds recipes absent from the item-seeded graph); the guard keeps a
    // future overlap from double-seeding.
    if (state.targetSeeded.has(recipeId)) continue;
    const rate = state.rates.get(recipeId) ?? new Fraction(0);
    if (rate.compare(0) <= 0) continue;
    const groupId = propagateGroups({ kind: "apShared", recipeId });
    const rep: Replica = {
      id: newReplicaId(state, `r:${recipeId}`),
      recipeId,
      executionRate: rate,
      consumerPath: [],
      blueprintGroupId: groupId,
      sharedAtArticulation: true,
    };
    state.replicas.push(rep);
    state.targetSeeded.set(recipeId, rep);
    state.stack.push({
      consumerId: recipeId,
      consumerReplicaId: rep.id,
      consumerRate: rate,
      blueprintGroupId: groupId,
      consumerPath: [],
    });
  }

  // The iterative walk drains `stack` and `boundaryEdges` interleaved.
  while (state.stack.length > 0 || state.boundaryEdges.length > 0) {
    // Clear pending boundary edges (from SCC emissions) first so the SCC
    // upstream work doesn't starve.
    while (state.boundaryEdges.length > 0) {
      const be = state.boundaryEdges.shift()!;
      processProducer(state, {
        producerId: be.producerId,
        producerItem: be.producerItem,
        consumerId: be.consumerId,
        consumerReplicaId: be.consumerReplicaId,
        consumerRate: be.consumerRate,
        consumerGroupId: be.consumerGroupId,
        consumerPath: be.consumerPath,
      });
    }
    if (state.stack.length === 0) continue;
    const frame = state.stack.pop()!;
    const consumer = state.g.nodes.get(frame.consumerId);
    if (!consumer) continue;
    const incoming = state.g.incoming.get(frame.consumerId) ?? [];
    // Split this consumer's demand across each input item's producers by LP rate
    // share; single-producer items degenerate to the full rate.
    for (const { edge, consumerRate } of splitConsumerDemand(
      state.g.nodes,
      state.rates,
      consumer,
      incoming,
      frame.consumerRate,
      state.targetDraw,
      undefined,
      state.boundaryShare,
    )) {
      processProducer(state, {
        producerId: edge.source,
        producerItem: edge.item,
        consumerId: frame.consumerId,
        consumerReplicaId: frame.consumerReplicaId,
        consumerRate,
        consumerGroupId: frame.blueprintGroupId,
        consumerPath: frame.consumerPath,
      });
    }
  }
}
