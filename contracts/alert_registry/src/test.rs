#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _, Ledger as _,
    },
    vec, Bytes, BytesN, Env, IntoVal, String,
};

// ----------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------

fn setup(env: &Env) -> (Address, AlertRegistryContractClient<'_>) {
    let contract_id = env.register(AlertRegistryContract, ());
    let client = AlertRegistryContractClient::new(env, &contract_id);
    (contract_id, client)
}

fn setup_initialized(env: &Env) -> (Address, AlertRegistryContractClient<'_>, Address) {
    let (contract_id, client) = setup(env);
    let admin = Address::generate(env);
    client.initialize(&admin);
    (contract_id, client, admin)
}

fn ws(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

fn hash(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

/// Builds the smallest WASM module the Soroban host accepts for upload: the
/// 8-byte header plus a `contractenvmetav0` custom section declaring the
/// interface version (protocol, pre-release = 0) of the running ledger.
fn minimal_contract_wasm(env: &Env) -> Bytes {
    let protocol = env.ledger().protocol_version();
    let name = b"contractenvmetav0";
    let mut payload: std::vec::Vec<u8> = std::vec::Vec::new();
    payload.extend_from_slice(&0u32.to_be_bytes()); // SC_ENV_META_KIND_INTERFACE_VERSION
    payload.extend_from_slice(&protocol.to_be_bytes()); // protocol
    payload.extend_from_slice(&0u32.to_be_bytes()); // pre-release

    let section_len = 1 + name.len() + payload.len();
    let mut wasm: std::vec::Vec<u8> = std::vec![0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    wasm.push(0x00); // custom section id
    wasm.push(section_len as u8);
    wasm.push(name.len() as u8);
    wasm.extend_from_slice(name);
    wasm.extend_from_slice(&payload);
    Bytes::from_slice(env, &wasm)
}

fn instance_ttl(env: &Env, contract_id: &Address) -> u32 {
    env.as_contract(contract_id, || env.storage().instance().get_ttl())
}

fn persistent_ttl(env: &Env, contract_id: &Address, key: &DataKey) -> u32 {
    env.as_contract(contract_id, || env.storage().persistent().get_ttl(key))
}

// ----------------------------------------------------------------------
// Governance: initialization and config
// ----------------------------------------------------------------------

#[test]
fn test_initialize_sets_admin_once() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);

    assert_eq!(client.get_admin(), Some(admin.clone()));
    assert_eq!(
        client.try_initialize(&Address::generate(&env)),
        Err(Ok(Error::AlreadyInitialized))
    );
}

#[test]
fn test_admin_config_update() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);

    let key = symbol_short!("FEE");
    let val = String::from_str(&env, "10");
    client.update_config(&admin, &key, &val);
    assert_eq!(client.get_config(&key), Some(val.clone()));

    let attacker = Address::generate(&env);
    assert_eq!(
        client.try_update_config(&attacker, &key, &val),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn test_admin_actions_require_initialization() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);
    let someone = Address::generate(&env);

    assert_eq!(
        client.try_propose_admin(&someone, &someone),
        Err(Ok(Error::NotInitialized))
    );
    assert_eq!(
        client.try_upgrade(&someone, &hash(&env, 1)),
        Err(Ok(Error::NotInitialized))
    );
    assert_eq!(
        client.try_accept_admin(&someone),
        Err(Ok(Error::NotInitialized))
    );
}

// ----------------------------------------------------------------------
// Two-step admin transfer
// ----------------------------------------------------------------------

#[test]
fn test_two_step_admin_transfer() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, client, admin) = setup_initialized(&env);
    let new_admin = Address::generate(&env);

    client.propose_admin(&admin, &new_admin);
    // Proposal alone does not move admin rights.
    assert_eq!(client.get_admin(), Some(admin.clone()));
    assert_eq!(client.get_pending_admin(), Some(new_admin.clone()));

    client.accept_admin(&new_admin);
    assert_eq!(
        env.auths(),
        std::vec![(
            new_admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    contract_id.clone(),
                    Symbol::new(&env, "accept_admin"),
                    vec![&env, new_admin.into_val(&env)],
                )),
                sub_invocations: std::vec![],
            }
        )]
    );
    assert_eq!(client.get_admin(), Some(new_admin.clone()));
    assert_eq!(client.get_pending_admin(), None);

    // The previous admin has lost governance rights.
    assert_eq!(
        client.try_propose_admin(&admin, &admin),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn test_propose_admin_rejects_non_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, _admin) = setup_initialized(&env);
    let attacker = Address::generate(&env);

    assert_eq!(
        client.try_propose_admin(&attacker, &attacker),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(client.get_pending_admin(), None);
}

#[test]
fn test_accept_admin_rejects_wrong_nominee_and_missing_proposal() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);
    let nominee = Address::generate(&env);
    let impostor = Address::generate(&env);

    assert_eq!(
        client.try_accept_admin(&nominee),
        Err(Ok(Error::NoPendingAdmin))
    );

    client.propose_admin(&admin, &nominee);
    assert_eq!(
        client.try_accept_admin(&impostor),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(client.get_admin(), Some(admin));
}

#[test]
fn test_cancel_admin_proposal() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);
    let nominee = Address::generate(&env);

    assert_eq!(
        client.try_cancel_admin_proposal(&admin),
        Err(Ok(Error::NoPendingAdmin))
    );

    client.propose_admin(&admin, &nominee);
    client.cancel_admin_proposal(&admin);
    assert_eq!(client.get_pending_admin(), None);
    assert_eq!(
        client.try_accept_admin(&nominee),
        Err(Ok(Error::NoPendingAdmin))
    );
}

#[test]
#[should_panic]
fn test_accept_admin_requires_nominee_signature() {
    let env = Env::default();
    let (contract_id, client) = setup(&env);
    let admin = Address::generate(&env);
    let nominee = Address::generate(&env);

    env.mock_all_auths();
    client.initialize(&admin);
    client.propose_admin(&admin, &nominee);

    // Only the *admin* signs: the nominee's require_auth must fail.
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &admin,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &contract_id,
            fn_name: "accept_admin",
            args: (&nominee,).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.accept_admin(&nominee);
}

// ----------------------------------------------------------------------
// Upgradeability
// ----------------------------------------------------------------------

#[test]
fn test_upgrade_rejects_non_admin() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, _admin) = setup_initialized(&env);
    let attacker = Address::generate(&env);
    let wasm_hash = env
        .deployer()
        .upload_contract_wasm(minimal_contract_wasm(&env));

    assert_eq!(
        client.try_upgrade(&attacker, &wasm_hash),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
#[should_panic]
fn test_upgrade_requires_admin_signature() {
    let env = Env::default();
    let (_, client) = setup(&env);
    let admin = Address::generate(&env);

    env.mock_all_auths();
    client.initialize(&admin);
    let wasm_hash = env
        .deployer()
        .upload_contract_wasm(minimal_contract_wasm(&env));

    // Clear mocked auths: the admin's require_auth must now fail.
    env.set_auths(&[]);
    client.upgrade(&admin, &wasm_hash);
}

#[test]
fn test_upgrade_by_admin_swaps_wasm_and_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, client, admin) = setup_initialized(&env);
    let wasm_hash = env
        .deployer()
        .upload_contract_wasm(minimal_contract_wasm(&env));

    client.upgrade(&admin, &wasm_hash);

    assert_eq!(
        env.auths(),
        std::vec![(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    contract_id.clone(),
                    Symbol::new(&env, "upgrade"),
                    vec![&env, admin.into_val(&env), wasm_hash.into_val(&env)],
                )),
                sub_invocations: std::vec![],
            }
        )]
    );

    let events = env.events().all();
    let last = events.last().unwrap();
    assert_eq!(last.0, contract_id);
    assert_eq!(last.1, (UPGRADE_EVT_KEY, admin.clone()).into_val(&env));
    let emitted: BytesN<32> = last.2.into_val(&env);
    assert_eq!(emitted, wasm_hash);
}

#[test]
fn test_upgrade_with_unknown_hash_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);

    // A hash that was never uploaded must not brick the contract.
    assert!(client.try_upgrade(&admin, &hash(&env, 0xAB)).is_err());
    assert_eq!(client.get_admin(), Some(admin));
}

// ----------------------------------------------------------------------
// Listeners, wallets and subscriptions (regression)
// ----------------------------------------------------------------------

#[test]
fn test_register_and_get_listener() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);

    let user = Address::generate(&env);
    let channel = symbol_short!("DISCORD");
    let target = String::from_str(&env, "https://discord.com/webhook/123");

    client.register_listener(&user, &channel, &target);
    assert_eq!(client.get_listener(&user, &channel), Some(target));
}

#[test]
fn test_register_wallet_and_list() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);

    let user = Address::generate(&env);
    let wallet_a = Address::generate(&env);
    let wallet_b = Address::generate(&env);

    client.register_wallet(&user, &wallet_a);
    client.register_wallet(&user, &wallet_b);
    // Re-registering the same wallet is idempotent.
    client.register_wallet(&user, &wallet_a);

    let wallets = client.get_wallets(&user);
    assert_eq!(wallets.len(), 2);
    assert!(wallets.contains(&wallet_a));
    assert!(wallets.contains(&wallet_b));
}

#[test]
fn test_subscribe_unsubscribe_lifecycle() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);

    let user = Address::generate(&env);
    let wallet = Address::generate(&env);
    client.register_wallet(&user, &wallet);

    let channel = symbol_short!("DISCORD");
    let subscription = AlertSubscription {
        wallet: wallet.clone(),
        channel: channel.clone(),
        target: String::from_str(&env, "https://discord.com/webhook/123"),
        active: true,
    };

    client.subscribe(&user, &subscription);
    assert_eq!(
        client.get_subscription(&user, &wallet, &channel),
        Some(subscription)
    );

    client.unsubscribe(&user, &wallet, &channel);
    assert_eq!(client.get_subscription(&user, &wallet, &channel), None);
    assert_eq!(
        client.try_unsubscribe(&user, &wallet, &channel),
        Err(Ok(Error::SubscriptionNotFound))
    );
}

#[test]
fn test_subscribe_without_registered_wallet_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);

    let user = Address::generate(&env);
    let subscription = AlertSubscription {
        wallet: Address::generate(&env),
        channel: symbol_short!("SLACK"),
        target: String::from_str(&env, "https://hooks.slack.com/services/x"),
        active: true,
    };

    assert_eq!(
        client.try_subscribe(&user, &subscription),
        Err(Ok(Error::WalletNotRegistered))
    );
}

#[test]
#[should_panic]
fn test_unauthorized_register_wallet_panics() {
    let env = Env::default();
    // Auths are NOT mocked here: require_auth() must panic without them.
    let (_, client) = setup(&env);
    client.register_wallet(&Address::generate(&env), &Address::generate(&env));
}

// ----------------------------------------------------------------------
// Workspaces and rule quota
// ----------------------------------------------------------------------

#[test]
fn test_workspace_namespace_isolation_and_operator_delegation() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);

    let ws_a = ws(&env, 1);
    let ws_b = ws(&env, 2);
    let admin_a = Address::generate(&env);
    let admin_b = Address::generate(&env);
    let op_a = Address::generate(&env);
    let outsider = Address::generate(&env);

    client.init_workspace(&ws_a, &admin_a);
    client.init_workspace(&ws_b, &admin_b);
    assert_eq!(
        client.try_init_workspace(&ws_a, &outsider),
        Err(Ok(Error::WorkspaceAlreadyInitialized))
    );

    let hash_1 = hash(&env, 9);
    assert_eq!(
        client.try_register_workspace_rule(&ws_a, &outsider, &1u64, &hash_1),
        Err(Ok(Error::Unauthorized))
    );

    client.grant_operator(&ws_a, &admin_a, &op_a);
    client.register_workspace_rule(&ws_a, &op_a, &42u64, &hash_1);
    assert_eq!(
        client.try_register_workspace_rule(&ws_b, &op_a, &42u64, &hash_1),
        Err(Ok(Error::Unauthorized))
    );

    let stored_a = client.get_workspace_rule(&ws_a, &42u64).unwrap();
    assert_eq!(stored_a.rule_hash, hash_1);
    assert_eq!(client.get_workspace_rule(&ws_b, &42u64), None);

    client.touch_workspace_rule(&ws_a, &42u64);
    assert_eq!(
        client.try_touch_workspace_rule(&ws_b, &42u64),
        Err(Ok(Error::RuleNotFound))
    );

    client.revoke_operator(&ws_a, &admin_a, &op_a);
    assert_eq!(
        client.try_register_workspace_rule(&ws_a, &op_a, &43u64, &hash_1),
        Err(Ok(Error::Unauthorized))
    );
    client.revoke_workspace_rule(&ws_a, &admin_a, &42u64);
    assert_eq!(client.get_workspace_rule(&ws_a, &42u64), None);
    assert_eq!(
        client.try_revoke_workspace_rule(&ws_a, &admin_a, &42u64),
        Err(Ok(Error::RuleNotFound))
    );
    assert_eq!(
        client.try_register_workspace_rule(&ws(&env, 3), &admin_a, &1u64, &hash_1),
        Err(Ok(Error::WorkspaceNotInitialized))
    );
}

#[test]
fn test_default_quota_is_applied() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);
    assert_eq!(
        client.get_max_rules_per_workspace(),
        DEFAULT_MAX_RULES_PER_WORKSPACE
    );
}

#[test]
fn test_quota_overflow_is_rejected_per_workspace() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);
    client.set_max_rules_per_workspace(&admin, &2);
    assert_eq!(client.get_max_rules_per_workspace(), 2);

    let ws_a = ws(&env, 1);
    let ws_b = ws(&env, 2);
    let ws_admin = Address::generate(&env);
    client.init_workspace(&ws_a, &ws_admin);
    client.init_workspace(&ws_b, &ws_admin);

    client.register_workspace_rule(&ws_a, &ws_admin, &1u64, &hash(&env, 1));
    client.register_workspace_rule(&ws_a, &ws_admin, &2u64, &hash(&env, 2));
    assert_eq!(client.get_workspace_rule_count(&ws_a), 2);

    // Third distinct rule overflows the cap and leaves state untouched.
    assert_eq!(
        client.try_register_workspace_rule(&ws_a, &ws_admin, &3u64, &hash(&env, 3)),
        Err(Ok(Error::QuotaExceeded))
    );
    assert_eq!(client.get_workspace_rule(&ws_a, &3u64), None);
    assert_eq!(client.get_workspace_rule_count(&ws_a), 2);

    // Updating an existing rule never consumes quota.
    client.register_workspace_rule(&ws_a, &ws_admin, &2u64, &hash(&env, 7));
    assert_eq!(
        client.get_workspace_rule(&ws_a, &2u64).unwrap().rule_hash,
        hash(&env, 7)
    );
    assert_eq!(client.get_workspace_rule_count(&ws_a), 2);

    // Quotas are tracked per workspace.
    client.register_workspace_rule(&ws_b, &ws_admin, &1u64, &hash(&env, 1));
    assert_eq!(client.get_workspace_rule_count(&ws_b), 1);

    // Revoking frees a slot.
    client.revoke_workspace_rule(&ws_a, &ws_admin, &1u64);
    assert_eq!(client.get_workspace_rule_count(&ws_a), 1);
    client.register_workspace_rule(&ws_a, &ws_admin, &3u64, &hash(&env, 3));
    assert_eq!(client.get_workspace_rule_count(&ws_a), 2);
}

#[test]
fn test_lowering_quota_blocks_new_rules_without_deleting() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);
    let ws_a = ws(&env, 1);
    let ws_admin = Address::generate(&env);
    client.init_workspace(&ws_a, &ws_admin);

    for id in 0..3u64 {
        client.register_workspace_rule(&ws_a, &ws_admin, &id, &hash(&env, id as u8));
    }
    client.set_max_rules_per_workspace(&admin, &1);

    assert_eq!(
        client.try_register_workspace_rule(&ws_a, &ws_admin, &10u64, &hash(&env, 10)),
        Err(Ok(Error::QuotaExceeded))
    );
    assert!(client.get_workspace_rule(&ws_a, &0u64).is_some());
    assert_eq!(client.get_workspace_rule_count(&ws_a), 3);
}

#[test]
fn test_set_quota_validation_and_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);
    let attacker = Address::generate(&env);

    assert_eq!(
        client.try_set_max_rules_per_workspace(&admin, &0),
        Err(Ok(Error::InvalidQuota))
    );
    assert_eq!(
        client.try_set_max_rules_per_workspace(&attacker, &500),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(
        client.get_max_rules_per_workspace(),
        DEFAULT_MAX_RULES_PER_WORKSPACE
    );
}

// ----------------------------------------------------------------------
// TTL auto-bump on state mutation
// ----------------------------------------------------------------------

#[test]
fn test_instance_ttl_extended_on_every_mutation() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, client, admin) = setup_initialized(&env);
    assert_eq!(instance_ttl(&env, &contract_id), INSTANCE_TTL_EXTEND_TO);

    let advance = INSTANCE_TTL_EXTEND_TO - INSTANCE_TTL_THRESHOLD + 1;
    let mutations: [&dyn Fn(); 4] = [
        &|| client.update_config(&admin, &symbol_short!("K"), &String::from_str(&env, "v")),
        &|| client.register_listener(&admin, &symbol_short!("TG"), &String::from_str(&env, "1")),
        &|| client.register_wallet(&admin, &Address::generate(&env)),
        &|| client.set_max_rules_per_workspace(&admin, &50),
    ];
    for mutate in mutations.iter() {
        env.ledger().with_mut(|li| li.sequence_number += advance);
        // Below the bump threshold now...
        assert!(instance_ttl(&env, &contract_id) < INSTANCE_TTL_THRESHOLD);
        mutate();
        // ...and restored to the full extension after the write.
        assert_eq!(instance_ttl(&env, &contract_id), INSTANCE_TTL_EXTEND_TO);
    }
}

#[test]
fn test_persistent_ttls_extended_on_rule_writes() {
    let env = Env::default();
    env.mock_all_auths();
    let (contract_id, client, _admin) = setup_initialized(&env);
    let ws_a = ws(&env, 1);
    let ws_admin = Address::generate(&env);
    client.init_workspace(&ws_a, &ws_admin);
    client.register_workspace_rule(&ws_a, &ws_admin, &7u64, &hash(&env, 7));

    let rule_key = DataKey::WorkspaceRule(ws_a.clone(), 7);
    let count_key = DataKey::WorkspaceRuleCount(ws_a.clone());
    let admin_key = DataKey::WorkspaceAdmin(ws_a.clone());
    for key in [&rule_key, &count_key, &admin_key] {
        assert_eq!(persistent_ttl(&env, &contract_id, key), RULE_TTL_EXTEND_TO);
    }

    // Age every entry until it is due for a bump, then mutate once.
    env.ledger()
        .with_mut(|li| li.sequence_number += RULE_TTL_EXTEND_TO - RULE_TTL_THRESHOLD + 1);
    for key in [&rule_key, &count_key, &admin_key] {
        assert!(persistent_ttl(&env, &contract_id, key) < RULE_TTL_THRESHOLD);
    }
    client.register_workspace_rule(&ws_a, &ws_admin, &7u64, &hash(&env, 8));
    for key in [&rule_key, &count_key, &admin_key] {
        assert_eq!(persistent_ttl(&env, &contract_id, key), RULE_TTL_EXTEND_TO);
    }
    assert_eq!(instance_ttl(&env, &contract_id), INSTANCE_TTL_EXTEND_TO);

    // touch_workspace_rule re-bumps without rewriting the rule.
    env.ledger()
        .with_mut(|li| li.sequence_number += RULE_TTL_EXTEND_TO - RULE_TTL_THRESHOLD + 1);
    client.touch_workspace_rule(&ws_a, &7u64);
    assert_eq!(
        persistent_ttl(&env, &contract_id, &rule_key),
        RULE_TTL_EXTEND_TO
    );
    assert_eq!(
        persistent_ttl(&env, &contract_id, &admin_key),
        RULE_TTL_EXTEND_TO
    );
}

// ----------------------------------------------------------------------
// CPU / memory budget regression benchmarks
// ----------------------------------------------------------------------
//
// Ceilings are deliberately strict (roughly 2-3x the measured cost with the
// natively registered contract, see `cargo test -- --nocapture`) so any
// accidental extra storage round-trip or unbounded loop fails CI instead of
// silently inflating fees on-chain. Metering is deterministic, so these do
// not flake across machines.
//
// Measured baseline (soroban-sdk 22): admin ops 32k-55k CPU / 4.5k-8k mem,
// rule write ~120k CPU / ~18k mem, rule read ~20k CPU / ~3k mem, write into
// a workspace holding 99 rules ~341k CPU / ~111k mem (host map growth).

const CPU_CEILING_ADMIN_OP: u64 = 150_000;
const MEM_CEILING_ADMIN_OP: u64 = 20_000;
const CPU_CEILING_RULE_WRITE: u64 = 300_000;
const MEM_CEILING_RULE_WRITE: u64 = 45_000;
const CPU_CEILING_FULL_WORKSPACE_WRITE: u64 = 750_000;
const MEM_CEILING_FULL_WORKSPACE_WRITE: u64 = 250_000;
const CPU_CEILING_READ: u64 = 50_000;
const MEM_CEILING_READ: u64 = 8_000;

fn measure<F: FnOnce()>(env: &Env, f: F) -> (u64, u64) {
    env.cost_estimate().budget().reset_default();
    f();
    let budget = env.cost_estimate().budget();
    (budget.cpu_instruction_cost(), budget.memory_bytes_cost())
}

fn assert_within(label: &str, (cpu, mem): (u64, u64), cpu_max: u64, mem_max: u64) {
    // Surfaced with `cargo test -- --nocapture` to track the benchmark trend.
    std::println!("[budget] {label}: cpu={cpu} (max {cpu_max}) mem={mem} (max {mem_max})");
    assert!(cpu > 0 && mem > 0, "{label}: budget was not metered");
    assert!(
        cpu <= cpu_max,
        "{label}: CPU instructions {cpu} exceeded ceiling {cpu_max}"
    );
    assert!(
        mem <= mem_max,
        "{label}: memory bytes {mem} exceeded ceiling {mem_max}"
    );
}

#[test]
fn bench_governance_operations_budget() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client) = setup(&env);
    let admin = Address::generate(&env);
    let nominee = Address::generate(&env);

    assert_within(
        "initialize",
        measure(&env, || client.initialize(&admin)),
        CPU_CEILING_ADMIN_OP,
        MEM_CEILING_ADMIN_OP,
    );
    assert_within(
        "propose_admin",
        measure(&env, || client.propose_admin(&admin, &nominee)),
        CPU_CEILING_ADMIN_OP,
        MEM_CEILING_ADMIN_OP,
    );
    assert_within(
        "accept_admin",
        measure(&env, || client.accept_admin(&nominee)),
        CPU_CEILING_ADMIN_OP,
        MEM_CEILING_ADMIN_OP,
    );
    assert_within(
        "set_max_rules_per_workspace",
        measure(&env, || client.set_max_rules_per_workspace(&nominee, &10)),
        CPU_CEILING_ADMIN_OP,
        MEM_CEILING_ADMIN_OP,
    );
}

#[test]
fn bench_upgrade_budget() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, admin) = setup_initialized(&env);
    let wasm_hash = env
        .deployer()
        .upload_contract_wasm(minimal_contract_wasm(&env));

    assert_within(
        "upgrade",
        measure(&env, || client.upgrade(&admin, &wasm_hash)),
        CPU_CEILING_ADMIN_OP,
        MEM_CEILING_ADMIN_OP,
    );
}

#[test]
fn bench_rule_write_and_read_budget() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, _admin) = setup_initialized(&env);
    let ws_a = ws(&env, 1);
    let ws_admin = Address::generate(&env);
    client.init_workspace(&ws_a, &ws_admin);

    assert_within(
        "register_workspace_rule (new)",
        measure(&env, || {
            client.register_workspace_rule(&ws_a, &ws_admin, &1u64, &hash(&env, 1))
        }),
        CPU_CEILING_RULE_WRITE,
        MEM_CEILING_RULE_WRITE,
    );
    assert_within(
        "register_workspace_rule (update)",
        measure(&env, || {
            client.register_workspace_rule(&ws_a, &ws_admin, &1u64, &hash(&env, 2))
        }),
        CPU_CEILING_RULE_WRITE,
        MEM_CEILING_RULE_WRITE,
    );
    assert_within(
        "revoke_workspace_rule",
        measure(&env, || {
            client.revoke_workspace_rule(&ws_a, &ws_admin, &1u64)
        }),
        CPU_CEILING_RULE_WRITE,
        MEM_CEILING_RULE_WRITE,
    );
    assert_within(
        "get_workspace_rule",
        measure(&env, || {
            client.get_workspace_rule(&ws_a, &1u64);
        }),
        CPU_CEILING_READ,
        MEM_CEILING_READ,
    );
}

#[test]
fn bench_rule_write_at_quota_boundary_budget() {
    let env = Env::default();
    env.mock_all_auths();
    let (_, client, _admin) = setup_initialized(&env);
    let ws_a = ws(&env, 1);
    let ws_admin = Address::generate(&env);
    client.init_workspace(&ws_a, &ws_admin);

    let last_slot = u64::from(DEFAULT_MAX_RULES_PER_WORKSPACE) - 1;
    for id in 0..last_slot {
        client.register_workspace_rule(&ws_a, &ws_admin, &id, &hash(&env, id as u8));
    }

    // Filling the final quota slot of a near-full workspace must stay within
    // a fixed ceiling: quota accounting is a single counter entry, never a
    // scan over the workspace's rules.
    assert_within(
        "register_workspace_rule (last quota slot)",
        measure(&env, || {
            client.register_workspace_rule(&ws_a, &ws_admin, &last_slot, &hash(&env, 0xFF))
        }),
        CPU_CEILING_FULL_WORKSPACE_WRITE,
        MEM_CEILING_FULL_WORKSPACE_WRITE,
    );
    assert_within(
        "register_workspace_rule (quota overflow rejection)",
        measure(&env, || {
            assert_eq!(
                client.try_register_workspace_rule(&ws_a, &ws_admin, &1_000u64, &hash(&env, 1)),
                Err(Ok(Error::QuotaExceeded))
            );
        }),
        CPU_CEILING_FULL_WORKSPACE_WRITE,
        MEM_CEILING_FULL_WORKSPACE_WRITE,
    );
}
