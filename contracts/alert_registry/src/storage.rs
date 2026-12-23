use soroban_sdk::{contracttype, Address, BytesN, Env};

/// Ledgers per day assuming a ~5s close time.
pub const DAY_IN_LEDGERS: u32 = 17_280;

/// Persistent entries are bumped once their remaining TTL drops below this.
pub const RULE_TTL_THRESHOLD: u32 = DAY_IN_LEDGERS;
/// Persistent entries are extended to live this many ledgers (~30 days).
pub const RULE_TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

/// The contract instance (and every instance-storage key) is bumped once its
/// remaining TTL drops below this.
pub const INSTANCE_TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
/// The contract instance is extended to live this many ledgers (~30 days).
pub const INSTANCE_TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

/// Default per-workspace rule quota applied until governance overrides it.
pub const DEFAULT_MAX_RULES_PER_WORKSPACE: u32 = 100;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    WorkspaceAdmin(BytesN<32>),
    WorkspaceOperator(BytesN<32>, Address),
    WorkspaceRule(BytesN<32>, u64),
    /// Number of live rules stored in a workspace (quota accounting).
    WorkspaceRuleCount(BytesN<32>),
    /// Governance admin nominated through `propose_admin`, awaiting acceptance.
    PendingAdmin,
    /// Global per-workspace rule quota.
    MaxRulesPerWorkspace,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceRule {
    pub workspace_id: BytesN<32>,
    pub rule_id: u64,
    pub rule_hash: BytesN<32>,
    pub enabled: bool,
    pub created_by: Address,
}

/// Extends the contract instance TTL (covers all instance-storage keys and
/// the contract code reference). Called on every state mutation.
pub fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, RULE_TTL_THRESHOLD, RULE_TTL_EXTEND_TO);
}

pub fn get_pending_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::PendingAdmin)
}

pub fn set_pending_admin(env: &Env, pending: &Address) {
    env.storage()
        .instance()
        .set(&DataKey::PendingAdmin, pending);
}

pub fn clear_pending_admin(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingAdmin);
}

pub fn get_max_rules_per_workspace(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MaxRulesPerWorkspace)
        .unwrap_or(DEFAULT_MAX_RULES_PER_WORKSPACE)
}

pub fn set_max_rules_per_workspace(env: &Env, max: u32) {
    env.storage()
        .instance()
        .set(&DataKey::MaxRulesPerWorkspace, &max);
}

pub fn get_workspace_rule_count(env: &Env, workspace_id: &BytesN<32>) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::WorkspaceRuleCount(workspace_id.clone()))
        .unwrap_or(0)
}

pub fn set_workspace_rule_count(env: &Env, workspace_id: &BytesN<32>, count: u32) {
    let key = DataKey::WorkspaceRuleCount(workspace_id.clone());
    env.storage().persistent().set(&key, &count);
    bump_persistent(env, &key);
}

pub fn get_workspace_admin(env: &Env, workspace_id: &BytesN<32>) -> Option<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::WorkspaceAdmin(workspace_id.clone()))
}

pub fn set_workspace_admin(env: &Env, workspace_id: &BytesN<32>, admin: &Address) {
    let key = DataKey::WorkspaceAdmin(workspace_id.clone());
    env.storage().persistent().set(&key, admin);
    bump_persistent(env, &key);
}

/// Bumps the workspace admin entry so an actively used workspace never
/// archives while its rules remain live.
pub fn extend_workspace_admin_ttl(env: &Env, workspace_id: &BytesN<32>) {
    let key = DataKey::WorkspaceAdmin(workspace_id.clone());
    if env.storage().persistent().has(&key) {
        bump_persistent(env, &key);
    }
}

pub fn is_workspace_operator(env: &Env, workspace_id: &BytesN<32>, operator: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::WorkspaceOperator(
            workspace_id.clone(),
            operator.clone(),
        ))
        .unwrap_or(false)
}

pub fn set_workspace_operator(env: &Env, workspace_id: &BytesN<32>, operator: &Address) {
    let key = DataKey::WorkspaceOperator(workspace_id.clone(), operator.clone());
    env.storage().persistent().set(&key, &true);
    bump_persistent(env, &key);
}

pub fn remove_workspace_operator(env: &Env, workspace_id: &BytesN<32>, operator: &Address) {
    let key = DataKey::WorkspaceOperator(workspace_id.clone(), operator.clone());
    env.storage().persistent().remove(&key);
}

pub fn has_workspace_rule(env: &Env, workspace_id: &BytesN<32>, rule_id: u64) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::WorkspaceRule(workspace_id.clone(), rule_id))
}

pub fn get_workspace_rule(
    env: &Env,
    workspace_id: &BytesN<32>,
    rule_id: u64,
) -> Option<WorkspaceRule> {
    env.storage()
        .persistent()
        .get(&DataKey::WorkspaceRule(workspace_id.clone(), rule_id))
}

pub fn set_workspace_rule(env: &Env, rule: &WorkspaceRule) {
    let key = DataKey::WorkspaceRule(rule.workspace_id.clone(), rule.rule_id);
    env.storage().persistent().set(&key, rule);
    bump_persistent(env, &key);
}

pub fn remove_workspace_rule(env: &Env, workspace_id: &BytesN<32>, rule_id: u64) {
    let key = DataKey::WorkspaceRule(workspace_id.clone(), rule_id);
    env.storage().persistent().remove(&key);
}

pub fn extend_rule_ttl(env: &Env, workspace_id: &BytesN<32>, rule_id: u64) -> bool {
    let key = DataKey::WorkspaceRule(workspace_id.clone(), rule_id);
    if !env.storage().persistent().has(&key) {
        return false;
    }
    bump_persistent(env, &key);
    true
}
