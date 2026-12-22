#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    String, Symbol, Vec,
};

mod storage;
use storage::{
    bump_instance, clear_pending_admin, extend_rule_ttl, extend_workspace_admin_ttl,
    get_max_rules_per_workspace as load_max_rules_per_workspace,
    get_pending_admin as load_pending_admin, get_workspace_admin,
    get_workspace_rule as load_workspace_rule,
    get_workspace_rule_count as load_workspace_rule_count, has_workspace_rule,
    is_workspace_operator, remove_workspace_operator, remove_workspace_rule,
    set_max_rules_per_workspace as store_max_rules_per_workspace, set_pending_admin,
    set_workspace_admin, set_workspace_operator, set_workspace_rule, set_workspace_rule_count,
};
pub use storage::{
    DataKey, WorkspaceRule, DEFAULT_MAX_RULES_PER_WORKSPACE, INSTANCE_TTL_EXTEND_TO,
    INSTANCE_TTL_THRESHOLD, RULE_TTL_EXTEND_TO, RULE_TTL_THRESHOLD,
};

#[cfg(test)]
mod test;

const REGISTRATION_KEY: Symbol = symbol_short!("REG_LIST");
const ADMIN_KEY: Symbol = symbol_short!("ADMIN");
const CONFIG_KEY: Symbol = symbol_short!("CONFIG");
const WALLETS_KEY: Symbol = symbol_short!("WALLETS");
const SUBS_KEY: Symbol = symbol_short!("SUBS");
const WALLET_REG_KEY: Symbol = symbol_short!("WALREG");
const SUB_EVT_KEY: Symbol = symbol_short!("SUB");
const UNSUB_EVT_KEY: Symbol = symbol_short!("UNSUB");
const RULE_REG_EVT_KEY: Symbol = symbol_short!("RULE_REG");
const RULE_REV_EVT_KEY: Symbol = symbol_short!("RULE_REV");
const ADMIN_PROPOSED_EVT_KEY: Symbol = symbol_short!("ADM_PROP");
const ADMIN_ACCEPTED_EVT_KEY: Symbol = symbol_short!("ADM_ACPT");
const ADMIN_CANCELLED_EVT_KEY: Symbol = symbol_short!("ADM_CNCL");
const UPGRADE_EVT_KEY: Symbol = symbol_short!("UPGRADE");
const QUOTA_EVT_KEY: Symbol = symbol_short!("QUOTA");

/// An alert subscription binding a registered wallet to a delivery channel
/// (e.g. "discord", "slack", "telegram", "webhook") and its target.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AlertSubscription {
    pub wallet: Address,
    pub channel: Symbol,
    pub target: String,
    pub active: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    Unauthorized = 1,
    AlreadyInitialized = 2,
    NotInitialized = 3,
    WalletNotRegistered = 4,
    SubscriptionNotFound = 5,
    WorkspaceAlreadyInitialized = 6,
    WorkspaceNotInitialized = 7,
    RuleNotFound = 8,
    /// `accept_admin` / `cancel_admin_proposal` called with no pending proposal.
    NoPendingAdmin = 9,
    /// Registering a new rule would exceed the per-workspace rule quota.
    QuotaExceeded = 10,
    /// A rule quota of zero was requested.
    InvalidQuota = 11,
}

#[contract]
pub struct AlertRegistryContract;

/// Loads the governance admin and verifies `admin` both matches it and has
/// authorized the current invocation.
fn require_admin(env: &Env, admin: &Address) -> Result<(), Error> {
    let current_admin: Address = env
        .storage()
        .instance()
        .get(&ADMIN_KEY)
        .ok_or(Error::NotInitialized)?;
    if *admin != current_admin {
        return Err(Error::Unauthorized);
    }
    admin.require_auth();
    Ok(())
}

/// Verifies `caller` is the workspace admin or a delegated operator and has
/// authorized the current invocation.
fn require_workspace_writer(
    env: &Env,
    workspace_id: &BytesN<32>,
    caller: &Address,
) -> Result<(), Error> {
    let ws_admin = get_workspace_admin(env, workspace_id).ok_or(Error::WorkspaceNotInitialized)?;
    if *caller != ws_admin && !is_workspace_operator(env, workspace_id, caller) {
        return Err(Error::Unauthorized);
    }
    caller.require_auth();
    Ok(())
}

#[contractimpl]
impl AlertRegistryContract {
    /// Initializes the contract with an admin governance address.
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&ADMIN_KEY) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&ADMIN_KEY, &admin);
        bump_instance(&env);
        Ok(())
    }

    /// Retrieves the current contract governance admin.
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&ADMIN_KEY)
    }

    // ------------------------------------------------------------------
    // Two-step governance admin transfer
    // ------------------------------------------------------------------

    /// Step 1 of the admin transfer: the current admin nominates a successor.
    /// Admin rights do not move until the nominee calls `accept_admin`, so a
    /// typo'd or uncontrolled address can never brick governance. Proposing
    /// again replaces any previous nomination.
    pub fn propose_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        set_pending_admin(&env, &new_admin);
        bump_instance(&env);
        env.events()
            .publish((ADMIN_PROPOSED_EVT_KEY, admin), new_admin);
        Ok(())
    }

    /// Step 2 of the admin transfer: the nominee proves control of the
    /// address and takes over governance.
    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let previous_admin: Address = env
            .storage()
            .instance()
            .get(&ADMIN_KEY)
            .ok_or(Error::NotInitialized)?;
        let pending = load_pending_admin(&env).ok_or(Error::NoPendingAdmin)?;
        if new_admin != pending {
            return Err(Error::Unauthorized);
        }
        new_admin.require_auth();

        env.storage().instance().set(&ADMIN_KEY, &new_admin);
        clear_pending_admin(&env);
        bump_instance(&env);
        env.events()
            .publish((ADMIN_ACCEPTED_EVT_KEY, previous_admin), new_admin);
        Ok(())
    }

    /// Withdraws a pending admin nomination (current admin only).
    pub fn cancel_admin_proposal(env: Env, admin: Address) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        let pending = load_pending_admin(&env).ok_or(Error::NoPendingAdmin)?;
        clear_pending_admin(&env);
        bump_instance(&env);
        env.events()
            .publish((ADMIN_CANCELLED_EVT_KEY, admin), pending);
        Ok(())
    }

    /// Returns the admin nominee awaiting acceptance, if any.
    pub fn get_pending_admin(env: Env) -> Option<Address> {
        load_pending_admin(&env)
    }

    // ------------------------------------------------------------------
    // Upgradeability
    // ------------------------------------------------------------------

    /// Replaces the contract's WASM code with a previously uploaded binary
    /// identified by `new_wasm_hash` (admin only). Storage is preserved.
    pub fn upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        bump_instance(&env);
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());
        env.events()
            .publish((UPGRADE_EVT_KEY, admin), new_wasm_hash);
        Ok(())
    }

    // ------------------------------------------------------------------
    // Global configuration
    // ------------------------------------------------------------------

    /// Updates a global system configuration parameter (Admin only).
    pub fn update_config(
        env: Env,
        admin: Address,
        key: Symbol,
        value: String,
    ) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        env.storage().instance().set(&(CONFIG_KEY, key), &value);
        bump_instance(&env);
        Ok(())
    }

    /// Queries a global system configuration parameter.
    pub fn get_config(env: Env, key: Symbol) -> Option<String> {
        env.storage().instance().get(&(CONFIG_KEY, key))
    }

    /// Sets the maximum number of rules a single workspace may hold (Admin
    /// only). Lowering the quota below a workspace's current count does not
    /// delete rules; it only blocks new registrations until the workspace is
    /// back under the cap.
    pub fn set_max_rules_per_workspace(env: Env, admin: Address, max: u32) -> Result<(), Error> {
        require_admin(&env, &admin)?;
        if max == 0 {
            return Err(Error::InvalidQuota);
        }
        store_max_rules_per_workspace(&env, max);
        bump_instance(&env);
        env.events().publish((QUOTA_EVT_KEY, admin), max);
        Ok(())
    }

    /// Returns the per-workspace rule quota currently enforced.
    pub fn get_max_rules_per_workspace(env: Env) -> u32 {
        load_max_rules_per_workspace(&env)
    }

    // ------------------------------------------------------------------
    // Listeners, wallets and subscriptions
    // ------------------------------------------------------------------

    /// Registers an alert listener preference on-chain for a user address.
    pub fn register_listener(env: Env, user: Address, channel: Symbol, target: String) {
        user.require_auth();

        // Store user preference in instance storage
        env.storage()
            .instance()
            .set(&(user.clone(), channel.clone()), &target);
        bump_instance(&env);

        // Publish event for off-chain ingestion watchers
        env.events()
            .publish((REGISTRATION_KEY, user, channel), target);
    }

    /// Queries the registered alert target for a given user and channel.
    pub fn get_listener(env: Env, user: Address, channel: Symbol) -> Option<String> {
        env.storage().instance().get(&(user, channel))
    }

    /// Registers a Stellar wallet address for a user, so it can later be
    /// referenced by an alert subscription. Idempotent: registering the same
    /// wallet twice does not create a duplicate entry.
    pub fn register_wallet(env: Env, user: Address, wallet: Address) {
        user.require_auth();

        let mut wallets = Self::get_wallets(env.clone(), user.clone());
        if !wallets.contains(&wallet) {
            wallets.push_back(wallet.clone());
            env.storage()
                .instance()
                .set(&(WALLETS_KEY, user.clone()), &wallets);
        }
        bump_instance(&env);

        env.events().publish((WALLET_REG_KEY, user), wallet);
    }

    /// Returns all wallets a user has registered, or an empty vector if none.
    pub fn get_wallets(env: Env, user: Address) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&(WALLETS_KEY, user))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Creates or updates an alert subscription for a wallet the user has
    /// already registered via `register_wallet`. Fails with
    /// `Error::WalletNotRegistered` if the wallet is unknown to this user.
    pub fn subscribe(
        env: Env,
        user: Address,
        subscription: AlertSubscription,
    ) -> Result<(), Error> {
        user.require_auth();

        let wallets = Self::get_wallets(env.clone(), user.clone());
        if !wallets.contains(&subscription.wallet) {
            return Err(Error::WalletNotRegistered);
        }

        env.storage().instance().set(
            &(
                SUBS_KEY,
                user.clone(),
                subscription.wallet.clone(),
                subscription.channel.clone(),
            ),
            &subscription,
        );
        bump_instance(&env);

        env.events().publish(
            (SUB_EVT_KEY, user, subscription.wallet.clone()),
            subscription.channel.clone(),
        );

        Ok(())
    }

    /// Removes a wallet's alert subscription for a given channel.
    pub fn unsubscribe(
        env: Env,
        user: Address,
        wallet: Address,
        channel: Symbol,
    ) -> Result<(), Error> {
        user.require_auth();

        let key = (SUBS_KEY, user.clone(), wallet.clone(), channel.clone());
        if !env.storage().instance().has(&key) {
            return Err(Error::SubscriptionNotFound);
        }
        env.storage().instance().remove(&key);
        bump_instance(&env);

        env.events().publish((UNSUB_EVT_KEY, user, wallet), channel);

        Ok(())
    }

    /// Retrieves a wallet's alert subscription for a given channel, if any.
    pub fn get_subscription(
        env: Env,
        user: Address,
        wallet: Address,
        channel: Symbol,
    ) -> Option<AlertSubscription> {
        env.storage()
            .instance()
            .get(&(SUBS_KEY, user, wallet, channel))
    }

    // ------------------------------------------------------------------
    // Multi-tenant workspaces
    // ------------------------------------------------------------------

    /// Initializes a multi-tenant workspace namespace with a workspace admin.
    pub fn init_workspace(env: Env, workspace_id: BytesN<32>, admin: Address) -> Result<(), Error> {
        if get_workspace_admin(&env, &workspace_id).is_some() {
            return Err(Error::WorkspaceAlreadyInitialized);
        }
        admin.require_auth();
        set_workspace_admin(&env, &workspace_id, &admin);
        bump_instance(&env);
        Ok(())
    }

    /// Grants operator permissions within a workspace namespace (Workspace admin only).
    pub fn grant_operator(
        env: Env,
        workspace_id: BytesN<32>,
        admin: Address,
        operator: Address,
    ) -> Result<(), Error> {
        let ws_admin =
            get_workspace_admin(&env, &workspace_id).ok_or(Error::WorkspaceNotInitialized)?;
        if admin != ws_admin {
            return Err(Error::Unauthorized);
        }
        admin.require_auth();
        set_workspace_operator(&env, &workspace_id, &operator);
        extend_workspace_admin_ttl(&env, &workspace_id);
        bump_instance(&env);
        Ok(())
    }

    /// Revokes operator permissions within a workspace namespace (Workspace admin only).
    pub fn revoke_operator(
        env: Env,
        workspace_id: BytesN<32>,
        admin: Address,
        operator: Address,
    ) -> Result<(), Error> {
        let ws_admin =
            get_workspace_admin(&env, &workspace_id).ok_or(Error::WorkspaceNotInitialized)?;
        if admin != ws_admin {
            return Err(Error::Unauthorized);
        }
        admin.require_auth();
        remove_workspace_operator(&env, &workspace_id, &operator);
        extend_workspace_admin_ttl(&env, &workspace_id);
        bump_instance(&env);
        Ok(())
    }

    /// Registers or updates an alert rule inside an isolated workspace
    /// namespace. Registering a *new* rule id counts against the
    /// per-workspace quota and fails with `Error::QuotaExceeded` once the cap
    /// is reached; updating an existing rule id never consumes quota.
    pub fn register_workspace_rule(
        env: Env,
        workspace_id: BytesN<32>,
        caller: Address,
        rule_id: u64,
        rule_hash: BytesN<32>,
    ) -> Result<(), Error> {
        require_workspace_writer(&env, &workspace_id, &caller)?;

        let is_new = !has_workspace_rule(&env, &workspace_id, rule_id);
        let count = load_workspace_rule_count(&env, &workspace_id);
        if is_new {
            if count >= load_max_rules_per_workspace(&env) {
                return Err(Error::QuotaExceeded);
            }
            set_workspace_rule_count(&env, &workspace_id, count + 1);
        } else {
            // Still bump the counter entry so it never archives before rules.
            set_workspace_rule_count(&env, &workspace_id, count);
        }

        let rule = WorkspaceRule {
            workspace_id: workspace_id.clone(),
            rule_id,
            rule_hash: rule_hash.clone(),
            enabled: true,
            created_by: caller,
        };
        set_workspace_rule(&env, &rule);
        extend_workspace_admin_ttl(&env, &workspace_id);
        bump_instance(&env);

        env.events()
            .publish((RULE_REG_EVT_KEY, workspace_id, rule_id), rule_hash);
        Ok(())
    }

    /// Revokes an alert rule inside an isolated workspace namespace, freeing
    /// one slot of the workspace quota.
    pub fn revoke_workspace_rule(
        env: Env,
        workspace_id: BytesN<32>,
        caller: Address,
        rule_id: u64,
    ) -> Result<(), Error> {
        require_workspace_writer(&env, &workspace_id, &caller)?;

        if !has_workspace_rule(&env, &workspace_id, rule_id) {
            return Err(Error::RuleNotFound);
        }
        remove_workspace_rule(&env, &workspace_id, rule_id);
        let count = load_workspace_rule_count(&env, &workspace_id);
        set_workspace_rule_count(&env, &workspace_id, count.saturating_sub(1));
        extend_workspace_admin_ttl(&env, &workspace_id);
        bump_instance(&env);

        env.events()
            .publish((RULE_REV_EVT_KEY, workspace_id, rule_id), true);
        Ok(())
    }

    /// Extends the persistent TTL of a stored workspace rule.
    pub fn touch_workspace_rule(
        env: Env,
        workspace_id: BytesN<32>,
        rule_id: u64,
    ) -> Result<(), Error> {
        if !extend_rule_ttl(&env, &workspace_id, rule_id) {
            return Err(Error::RuleNotFound);
        }
        extend_workspace_admin_ttl(&env, &workspace_id);
        bump_instance(&env);
        Ok(())
    }

    /// Reads a workspace rule from persistent storage.
    pub fn get_workspace_rule(
        env: Env,
        workspace_id: BytesN<32>,
        rule_id: u64,
    ) -> Option<WorkspaceRule> {
        load_workspace_rule(&env, &workspace_id, rule_id)
    }

    /// Returns how many rules a workspace currently holds against its quota.
    pub fn get_workspace_rule_count(env: Env, workspace_id: BytesN<32>) -> u32 {
        load_workspace_rule_count(&env, &workspace_id)
    }
}
