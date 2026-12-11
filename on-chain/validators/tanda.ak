use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, IntervalBound}
use aiken/primitive/bytearray
use cardano/address.{Credential}
use cardano/assets.{
  AssetName, PolicyId, add, from_asset, from_lovelace, lovelace_of, quantity_of,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use helpers.{
  mock_input, mock_output_reference, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

// Tanda: rotating savings circles (ROSCA) with collateral-backed default
// protection. See spec/tanda.md for the full specification.
//
// One UTxO per circle, identified by a one-shot thread NFT. The datum is the
// full state; every transition checks value conservation against the datum,
// so the validator — not off-chain code — is the source of truth.
//
// Composition with ContractsLibrary: Create (mint) and Join read the Settings
// UTxO as a reference input and refuse while `pause_protocol` is true. Payout,
// default settlement, cancellation and refunds are never paused: funds in a
// circle can always leave according to the rules.

pub type Phase {
  Filling
  Active
  Finished
}

pub type CircleDatum {
  organizer: VerificationKeyHash,
  members: List<VerificationKeyHash>,
  // Parallel to `members`. 0 while a member has not joined yet; reduced by
  // slashing when a member defaults on a round.
  collaterals: List<Int>,
  contribution: Int,
  collateral_required: Int,
  // Min-ADA buffer locked by the organizer at creation, returned at the end.
  buffer: Int,
  round: Int,
  // Parallel to `members`: who has contributed in the current round.
  contributed: List<Bool>,
  round_deadline: Int,
  round_duration: Int,
  phase: Phase,
  thread_policy: PolicyId,
  thread_name: AssetName,
  // The one-shot seed UTxO the thread policy is parameterised by. Carried in
  // the datum so anyone can re-derive the thread script from chain state
  // alone — burning it at cancel/final payout stays permissionless.
  seed_tx_hash: ByteArray,
  seed_index: Int,
}

pub type CircleAction {
  Join { member_index: Int }
  Cancel
  Contribute { member_index: Int }
  Payout
  SettleDefault
}

// --------------------------- THREAD TOKEN -----------------------------------
// One-shot minting policy for the circle thread NFT, gated by the
// contracts-library Settings pause flag. Burning is always allowed so a
// finished or cancelled circle can always close.

pub type ThreadAction {
  MintThread
  BurnThread
}

validator thread(
  utxo_ref: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(rdmr: ThreadAction, policy_id: PolicyId, tx: Transaction) {
    let Transaction { inputs, mint, .. } = tx
    expect [Pair(_asset_name, amount)] = mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    when rdmr is {
      MintThread -> {
        let settings = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect Some(_input) = list.find(
          inputs,
          fn(input) { input.output_reference == utxo_ref },
        )
        !settings.pause_protocol && amount == 1
      }
      BurnThread -> amount == -1
    }
  }

  else(_) {
    fail
  }
}

// --------------------------- CIRCLE VALIDATOR -------------------------------

validator circle(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<CircleDatum>,
    redeemer: CircleAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own_input) = list.find(
      tx.inputs,
      fn(input) { input.output_reference == own_ref },
    )
    // The circle UTxO must hold its thread NFT, and it must be the only
    // input from the circle script address: spending two circles in one
    // transaction would let one payment output satisfy both circles'
    // obligations (double satisfaction across circles).
    quantity_of(own_input.output.value, d.thread_policy, d.thread_name) == 1 && list.count(
      tx.inputs,
      fn(input) { input.output.address == own_input.output.address },
    ) == 1 && valid_datum(d) && check_transition(
      d,
      redeemer,
      own_input,
      tx,
      settings_policy,
      settings_token_name,
    )
  }

  else(_) {
    fail
  }
}

// --------------------------- INVARIANTS -------------------------------------

/// Shape and bound checks every circle datum must satisfy, on every spend.
/// Joiners rely on this: a malformed circle can never accept collateral.
pub fn valid_datum(d: CircleDatum) -> Bool {
  let n = list.length(d.members)
  // Phase consistency: the datum is created by whoever mints the thread NFT,
  // so every state a joiner might lock collateral into must be a state the
  // state machine itself can produce. A Filling circle has no contributions
  // collected yet (otherwise Cancel would not account for them), an Active
  // circle's collateral still covers every remaining round's default, and
  // Finished is never a resting state (the final payout burns the thread).
  let phase_ok = when d.phase is {
    Filling ->
      d.round == 0 && list.all(d.contributed, fn(c) { !c }) && list.all(
        d.collaterals,
        fn(c) { c == 0 || c == d.collateral_required },
      )
    Active ->
      list.all(d.collaterals, fn(c) { c >= ( n - d.round ) * d.contribution })
    Finished -> False
  }
  n >= 2 && list.length(d.collaterals) == n && list.length(d.contributed) == n && d.contribution > 0 && // Collateral covers the worst case: a member defaulting on every one of
  // the n rounds (each default slashes one contribution).
  d.collateral_required >= n * d.contribution && d.buffer >= 2_000_000 && d.round_duration > 0 && d.round >= 0 && d.round < n && list.all(
    d.collaterals,
    fn(c) { c >= 0 && c <= d.collateral_required },
  ) && unique(d.members) && phase_ok && // Key hashes and policy ids must be real 28-byte hashes: a malformed
  // member could never sign or be paid, trapping refunds.
  bytearray.length(d.organizer) == 28 && list.all(
    d.members,
    fn(m) { bytearray.length(m) == 28 },
  ) && bytearray.length(d.thread_policy) == 28 && bytearray.length(
    d.seed_tx_hash,
  ) == 32 && d.seed_index >= 0
}

fn unique(members: List<VerificationKeyHash>) -> Bool {
  when members is {
    [] -> True
    [head, ..tail] -> !list.has(tail, head) && unique(tail)
  }
}

/// Lovelace the circle UTxO must hold for a given datum.
pub fn expected_value(d: CircleDatum) -> Int {
  let collected = list.count(d.contributed, fn(c) { c }) * d.contribution
  d.buffer + sum(d.collaterals) + collected
}

fn sum(xs: List<Int>) -> Int {
  list.foldl(xs, 0, fn(x, acc) { x + acc })
}

// --------------------------- TRANSITIONS ------------------------------------

fn check_transition(
  d: CircleDatum,
  action: CircleAction,
  own_input: Input,
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  // Value conservation: the spent UTxO holds exactly what the datum says —
  // the expected lovelace plus the thread NFT and nothing else, so no extra
  // native asset locked in the circle can be skimmed by whoever triggers a
  // transition.
  own_input.output.value == (
    from_lovelace(expected_value(d))
      |> add(d.thread_policy, d.thread_name, 1)
  ) && when action is {
    Join { member_index } ->
      join(d, member_index, own_input, tx, settings_policy, settings_token_name)
    Cancel -> cancel(d, tx)
    Contribute { member_index } -> contribute(d, member_index, own_input, tx)
    Payout -> payout(d, own_input, tx, False)
    SettleDefault -> payout(d, own_input, tx, True)
  }
}

fn join(
  d: CircleDatum,
  member_index: Int,
  own_input: Input,
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  let settings = protocol_settings.read(
    tx,
    settings_policy,
    settings_token_name,
  )
  expect Some(member) = list.at(d.members, member_index)
  expect Some(current) = list.at(d.collaterals, member_index)
  let collaterals = replace_at(
    d.collaterals,
    member_index,
    d.collateral_required,
  )
  let all_joined = list.all(collaterals, fn(c) { c > 0 })
  let new_datum = if all_joined {
    CircleDatum {
      ..d,
      collaterals,
      phase: Active,
      round: 0,
      contributed: list.map(d.members, fn(_) { False }),
      // Deadline from the validity upper bound: the transaction can be
      // submitted any time up to that bound, so members always get a full
      // round duration from submission. A lower bound can lie in the past
      // and would make the first round settleable immediately.
      round_deadline: upper_bound(tx) + d.round_duration,
    }
  } else {
    CircleDatum { ..d, collaterals }
  }
  !settings.pause_protocol && d.phase == Filling && current == 0 && signed_by(
    tx,
    member,
  ) && continuing_output(tx, own_input, new_datum)
}

fn cancel(d: CircleDatum, tx: Transaction) -> Bool {
  // Only before the circle starts. Every joined member is refunded exactly
  // their collateral, the buffer returns to the organizer, thread burns.
  // The organizer can cancel, and so can any member who already locked
  // collateral — otherwise a vanished organizer would trap joined members'
  // collateral in a circle that never fills.
  let joined_member_signed = list.zip(d.members, d.collaterals)
    |> list.any(
        fn(pair) {
          let (member, collateral) = pair
          collateral > 0 && signed_by(tx, member)
        },
      )
  let obligations = list.zip(d.members, d.collaterals)
    |> list.map(
        fn(pair) {
          let (member, collateral) = pair
          (member, collateral)
        },
      )
  d.phase == Filling && ( signed_by(tx, d.organizer) || joined_member_signed ) && burns_thread(
    d,
    tx,
  ) && no_continuing_output(tx, d) && obligations_paid(
    tx,
    [(d.organizer, d.buffer), ..obligations],
  )
}

fn contribute(
  d: CircleDatum,
  member_index: Int,
  own_input: Input,
  tx: Transaction,
) -> Bool {
  expect Some(member) = list.at(d.members, member_index)
  expect Some(already) = list.at(d.contributed, member_index)
  let new_datum = CircleDatum {
    ..d,
    contributed: replace_at(d.contributed, member_index, True),
  }
  d.phase == Active && !already && signed_by(tx, member) && continuing_output(
    tx,
    own_input,
    new_datum,
  )
}

/// Shared logic for Payout (mask full) and SettleDefault (past deadline,
/// missing contributions slashed from collateral). Permissionless: anyone
/// can trigger once the conditions hold.
fn payout(
  d: CircleDatum,
  own_input: Input,
  tx: Transaction,
  settle_default: Bool,
) -> Bool {
  let n = list.length(d.members)
  expect Some(recipient) = list.at(d.members, d.round)
  let mask_full = list.all(d.contributed, fn(c) { c })
  let conditions = if settle_default {
    !mask_full && lower_bound(tx) > d.round_deadline
  } else {
    mask_full
  }
  // Slash missing contributions from collateral (no-op when mask is full).
  let collaterals = list.zip(d.collaterals, d.contributed)
    |> list.map(
        fn(pair) {
          let (collateral, paid) = pair
          if paid {
            collateral
          } else {
            collateral - d.contribution
          }
        },
      )
  let pot = n * d.contribution
  let is_last_round = d.round == n - 1
  conditions && d.phase == Active && list.all(collaterals, fn(c) { c >= 0 }) && if is_last_round {
    // Close the circle: refund all remaining collateral, return the buffer,
    // burn the thread NFT, no continuing output. Obligations are checked
    // combined per payee: the pot recipient is also owed a collateral
    // refund (and the organizer may be a member), so checking each amount
    // separately against the same payment output would let whoever
    // triggers the final payout pocket the smaller obligation.
    let refunds = list.zip(d.members, collaterals)
      |> list.map(
          fn(pair) {
            let (member, collateral) = pair
            (member, collateral)
          },
        )
    burns_thread(d, tx) && no_continuing_output(tx, d) && obligations_paid(
      tx,
      [(recipient, pot), (d.organizer, d.buffer), ..refunds],
    )
  } else {
    paid_to(tx, recipient) >= pot && {
      let new_deadline = max(
        d.round_deadline + d.round_duration,
        // Upper bound, as in Join: a late payout still gives the next round
        // a full duration from submission.
        upper_bound(tx) + d.round_duration,
      )
      let new_datum = CircleDatum {
        ..d,
        collaterals,
        round: d.round + 1,
        contributed: list.map(d.members, fn(_) { False }),
        round_deadline: new_deadline,
      }
      continuing_output(tx, own_input, new_datum)
    }
  }
}

// --------------------------- HELPERS ----------------------------------------

fn signed_by(tx: Transaction, pkh: VerificationKeyHash) -> Bool {
  list.has(tx.extra_signatories, pkh)
}

/// Total lovelace paid to a verification-key address across all outputs.
fn paid_to(tx: Transaction, pkh: VerificationKeyHash) -> Int {
  tx.outputs
    |> list.filter(
        fn(output) {
          output.address.payment_credential == Credential.VerificationKey(pkh)
        },
      )
    |> list.foldl(0, fn(output, acc) { acc + lovelace_of(output.value) })
}

/// Every obligation is paid, with amounts owed to the same key hash summed
/// before comparing against what that hash actually receives. Checking each
/// obligation separately would double-count one payment output whenever a
/// payee is owed two amounts (pot + refund, refund + buffer).
fn obligations_paid(
  tx: Transaction,
  obligations: List<(VerificationKeyHash, Int)>,
) -> Bool {
  list.all(
    obligations,
    fn(obligation) {
      let (pkh, _) = obligation
      let total_owed = obligations
        |> list.filter(fn(other) { other.1st == pkh })
        |> list.foldl(0, fn(other, acc) { acc + other.2nd })
      paid_to(tx, pkh) >= total_owed
    },
  )
}

fn burns_thread(d: CircleDatum, tx: Transaction) -> Bool {
  quantity_of(tx.mint, d.thread_policy, d.thread_name) == -1
}

/// Exactly one output back to the circle script address, holding the thread
/// NFT, the expected datum, and exactly the value the new datum implies.
/// The exact-value check is what makes every transition conserve funds:
/// whatever leaves the circle is fully accounted by the payment checks.
fn continuing_output(
  tx: Transaction,
  own_input: Input,
  new_datum: CircleDatum,
) -> Bool {
  let script_outputs = list.filter(
    tx.outputs,
    fn(output) { output.address == own_input.output.address },
  )
  expect [output] = script_outputs
  output.datum == InlineDatum(new_datum) && output.value == (
    from_lovelace(expected_value(new_datum))
      |> add(new_datum.thread_policy, new_datum.thread_name, 1)
  )
}

fn no_continuing_output(tx: Transaction, d: CircleDatum) -> Bool {
  // No output may carry the thread NFT onwards (it is being burned) — the
  // burn check plus value accounting cover the rest.
  list.all(
    tx.outputs,
    fn(output) {
      quantity_of(output.value, d.thread_policy, d.thread_name) == 0
    },
  )
}

fn replace_at(xs: List<a>, index: Int, value: a) -> List<a> {
  xs
    |> list.indexed_map(
        fn(i, x) {
          if i == index {
            value
          } else {
            x
          }
        },
      )
}

fn lower_bound(tx: Transaction) -> Int {
  let IntervalBound { bound_type, .. } = tx.validity_range.lower_bound
  expect Finite(time) = bound_type
  time
}

fn upper_bound(tx: Transaction) -> Int {
  let IntervalBound { bound_type, .. } = tx.validity_range.upper_bound
  expect Finite(time) = bound_type
  time
}

fn max(a: Int, b: Int) -> Int {
  if a > b {
    a
  } else {
    b
  }
}

// --------------------------- TESTS ------------------------------------------

const organizer = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const member0 = #"00000000000000000000000000000000000000000000000000000000"

const member1 = #"11111111111111111111111111111111111111111111111111111111"

const member2 = #"22222222222222222222222222222222222222222222222222222222"

const thread_policy =
  #"33333333333333333333333333333333333333333333333333333333"

const thread_name = "TANDA"

fn test_datum() -> CircleDatum {
  CircleDatum {
    organizer,
    members: [member0, member1, member2],
    collaterals: [0, 0, 0],
    contribution: 10_000_000,
    collateral_required: 30_000_000,
    buffer: 2_000_000,
    round: 0,
    contributed: [False, False, False],
    round_deadline: 0,
    round_duration: 86_400_000,
    phase: Filling,
    thread_policy,
    thread_name,
    seed_tx_hash: #"0000000000000000000000000000000000000000000000000000000000000000",
    seed_index: 0,
  }
}

fn circle_input(d: CircleDatum) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: Output {
      address: address.from_script(
        #"44444444444444444444444444444444444444444444444444444444",
      ),
      value: from_lovelace(expected_value(d))
        |> add(thread_policy, thread_name, 1),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn continuing(d: CircleDatum) -> Output {
  Output {
    address: address.from_script(
      #"44444444444444444444444444444444444444444444444444444444",
    ),
    value: from_lovelace(expected_value(d))
      |> add(thread_policy, thread_name, 1),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn pay_to(pkh: VerificationKeyHash, lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(pkh),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn run_spend(d: CircleDatum, action: CircleAction, tx: Transaction) -> Bool {
  circle.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(d),
    action,
    mock_output_reference(0),
    tx,
  )
}

fn base_tx(d: CircleDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [circle_input(d)],
    validity_range: interval.between(1_000_000, 2_000_000),
  }
}

test join_locks_collateral() {
  let d = test_datum()
  let joined = CircleDatum { ..d, collaterals: [30_000_000, 0, 0] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(joined)],
    extra_signatories: [member0],
  }
    |> with_settings(False)
  run_spend(d, Join { member_index: 0 }, tx)
}

test fail_join_when_paused() fail {
  let d = test_datum()
  let joined = CircleDatum { ..d, collaterals: [30_000_000, 0, 0] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(joined)],
    extra_signatories: [member0],
  }
    |> with_settings(True)
  run_spend(d, Join { member_index: 0 }, tx)
}

test fail_join_without_signature() fail {
  let d = test_datum()
  let joined = CircleDatum { ..d, collaterals: [30_000_000, 0, 0] }
  let tx = Transaction { ..base_tx(d), outputs: [continuing(joined)] }
    |> with_settings(False)
  run_spend(d, Join { member_index: 0 }, tx)
}

test fail_join_twice() fail {
  let d = CircleDatum { ..test_datum(), collaterals: [30_000_000, 0, 0] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(d)],
    extra_signatories: [member0],
  }
    |> with_settings(False)
  run_spend(d, Join { member_index: 0 }, tx)
}

test last_join_activates_circle() {
  let d = CircleDatum {
    ..test_datum(),
    collaterals: [30_000_000, 30_000_000, 0],
  }
  let active = CircleDatum {
    ..d,
    collaterals: [30_000_000, 30_000_000, 30_000_000],
    phase: Active,
    // Deadline from the validity upper bound (base_tx: 1_000_000..2_000_000).
    round_deadline: 2_000_000 + 86_400_000,
  }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(active)],
    extra_signatories: [member2],
  }
    |> with_settings(False)
  run_spend(d, Join { member_index: 2 }, tx)
}

fn active_datum() -> CircleDatum {
  CircleDatum {
    ..test_datum(),
    collaterals: [30_000_000, 30_000_000, 30_000_000],
    phase: Active,
    round_deadline: 87_400_000,
  }
}

test contribute_marks_member() {
  let d = active_datum()
  let after = CircleDatum { ..d, contributed: [True, False, False] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(after)],
    extra_signatories: [member0],
  }
  run_spend(d, Contribute { member_index: 0 }, tx)
}

test fail_contribute_twice() fail {
  let d = CircleDatum { ..active_datum(), contributed: [True, False, False] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(d)],
    extra_signatories: [member0],
  }
  run_spend(d, Contribute { member_index: 0 }, tx)
}

test payout_full_mask_advances_round() {
  let d = CircleDatum { ..active_datum(), contributed: [True, True, True] }
  let after = CircleDatum {
    ..d,
    round: 1,
    contributed: [False, False, False],
    round_deadline: 87_400_000 + 86_400_000,
  }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(after), pay_to(member0, 30_000_000)],
  }
  run_spend(d, Payout, tx)
}

test fail_payout_to_wrong_member() fail {
  let d = CircleDatum { ..active_datum(), contributed: [True, True, True] }
  let after = CircleDatum {
    ..d,
    round: 1,
    contributed: [False, False, False],
    round_deadline: 87_400_000 + 86_400_000,
  }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(after), pay_to(member1, 30_000_000)],
  }
  run_spend(d, Payout, tx)
}

test fail_payout_incomplete_mask() fail {
  let d = CircleDatum { ..active_datum(), contributed: [True, True, False] }
  let tx = Transaction { ..base_tx(d), outputs: [pay_to(member0, 30_000_000)] }
  run_spend(d, Payout, tx)
}

test settle_default_slashes_collateral() {
  // member2 missed the round; after the deadline anyone settles: member2's
  // collateral drops by one contribution and member0 still gets the full pot.
  let d = CircleDatum { ..active_datum(), contributed: [True, True, False] }
  let after = CircleDatum {
    ..d,
    collaterals: [30_000_000, 30_000_000, 20_000_000],
    round: 1,
    contributed: [False, False, False],
    // max(old deadline, validity upper bound) + duration.
    round_deadline: 91_000_000 + 86_400_000,
  }
  let tx = Transaction {
    ..base_tx(d),
    validity_range: interval.between(90_000_000, 91_000_000),
    outputs: [continuing(after), pay_to(member0, 30_000_000)],
  }
  run_spend(d, SettleDefault, tx)
}

test fail_settle_before_deadline() fail {
  let d = CircleDatum { ..active_datum(), contributed: [True, True, False] }
  let tx = Transaction { ..base_tx(d), outputs: [pay_to(member0, 30_000_000)] }
  run_spend(d, SettleDefault, tx)
}

test final_payout_refunds_collateral_and_burns_thread() {
  let d = CircleDatum {
    ..active_datum(),
    round: 2,
    contributed: [True, True, True],
    collaterals: [30_000_000, 20_000_000, 30_000_000],
  }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [
      // member2 is owed the 30 ADA pot AND their 30 ADA collateral refund.
      pay_to(member2, 60_000_000),
      pay_to(member0, 30_000_000),
      pay_to(member1, 20_000_000),
      pay_to(organizer, 2_000_000),
    ],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Payout, tx)
}

test cancel_refunds_joined_members() {
  let d = CircleDatum { ..test_datum(), collaterals: [30_000_000, 0, 0] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [pay_to(member0, 30_000_000), pay_to(organizer, 2_000_000)],
    extra_signatories: [organizer],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Cancel, tx)
}

test fail_cancel_after_start() fail {
  let d = active_datum()
  let tx = Transaction {
    ..base_tx(d),
    outputs: [pay_to(organizer, 2_000_000)],
    extra_signatories: [organizer],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Cancel, tx)
}

test fail_undercollateralized_circle() fail {
  // collateral_required must cover n defaults: 3 members x 10 ADA = 30 ADA.
  let d = CircleDatum { ..test_datum(), collateral_required: 20_000_000 }
  let joined = CircleDatum { ..d, collaterals: [20_000_000, 0, 0] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [continuing(joined)],
    extra_signatories: [member0],
  }
    |> with_settings(False)
  run_spend(d, Join { member_index: 0 }, tx)
}

test thread_mint_one_shot_and_pause_gated() {
  let utxo_ref = mock_output_reference(7)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(utxo_ref)],
    mint: from_asset(thread_policy, thread_name, 1),
  }
    |> with_settings(False)
  thread.mint(
    utxo_ref,
    test_settings_policy,
    test_settings_token_name,
    MintThread,
    thread_policy,
    tx,
  )
}

test fail_thread_mint_when_paused() fail {
  let utxo_ref = mock_output_reference(7)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(utxo_ref)],
    mint: from_asset(thread_policy, thread_name, 1),
  }
    |> with_settings(True)
  thread.mint(
    utxo_ref,
    test_settings_policy,
    test_settings_token_name,
    MintThread,
    thread_policy,
    tx,
  )
}

test fail_final_payout_double_counts_recipient_refund() fail {
  // Regression: paying the recipient max(pot, refund) instead of pot+refund
  // must not satisfy both obligations with one output.
  let d = CircleDatum {
    ..active_datum(),
    round: 2,
    contributed: [True, True, True],
    collaterals: [30_000_000, 20_000_000, 30_000_000],
  }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [
      pay_to(member2, 30_000_000),
      pay_to(member0, 30_000_000),
      pay_to(member1, 20_000_000),
      pay_to(organizer, 2_000_000),
    ],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Payout, tx)
}

test fail_two_circles_in_one_transaction() fail {
  // Regression: a second input from the circle script address is refused,
  // so one payment can never satisfy two circles at once.
  let d = CircleDatum { ..active_datum(), contributed: [True, True, True] }
  let after = CircleDatum {
    ..d,
    round: 1,
    contributed: [False, False, False],
    round_deadline: 87_400_000 + 86_400_000,
  }
  let other_circle = Input {
    output_reference: mock_output_reference(1),
    output: circle_input(d).output,
  }
  let tx = Transaction {
    ..base_tx(d),
    inputs: [circle_input(d), other_circle],
    outputs: [continuing(after), pay_to(member0, 30_000_000)],
  }
  run_spend(d, Payout, tx)
}

test joined_member_can_cancel_filling_circle() {
  // A joined member can exit a circle that never fills, even if the
  // organizer never signs: refunds and buffer still go to their owners.
  let d = CircleDatum { ..test_datum(), collaterals: [30_000_000, 0, 0] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [pay_to(member0, 30_000_000), pay_to(organizer, 2_000_000)],
    extra_signatories: [member0],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Cancel, tx)
}

test fail_finished_phase_datum() fail {
  // Finished is never a resting state; such a UTxO could never move.
  let d = CircleDatum { ..test_datum(), phase: Finished }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [pay_to(organizer, 2_000_000)],
    extra_signatories: [organizer],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Cancel, tx)
}

test fail_filling_datum_with_contributions_preset() fail {
  // A Filling datum claiming contributions were collected would let Cancel
  // pocket them: refunds only account for collateral + buffer.
  let d = CircleDatum { ..test_datum(), contributed: [True, False, False] }
  let tx = Transaction {
    ..base_tx(d),
    outputs: [pay_to(organizer, 2_000_000)],
    extra_signatories: [organizer],
    mint: from_asset(thread_policy, thread_name, -1),
  }
  run_spend(d, Cancel, tx)
}
