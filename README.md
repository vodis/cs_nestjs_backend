# CraftScript NestJS Backend

Backend gateway for CraftScript API traffic. This service owns public REST/WS contracts, request validation, auth integration, orchestration to side services, and non-sensitive asset/market metadata exposed to clients.

Start with [AGENT_GUIDE.md](./AGENT_GUIDE.md) for architecture policy and [docs/architecture/security-architecture-audit.md](./docs/architecture/security-architecture-audit.md) for current security/architecture gaps.

## Local Setup

```bash
pnpm install
cp .env.example .env
pnpm run start:dev
```

## Checks

```bash
pnpm test
pnpm run test:e2e
pnpm run lint
pnpm run build
```

## Runtime

- API prefix: `/api/v1`
- Health: `/health`
- Swagger: `/swagger`
- Production deploy authority: `cs_orchestrator`

### Swap execution contract

An authenticated NEAR wallet must be linked before executable swap preparation.
Wallet responses expose `ownershipVerified` for NEAR links so clients can show
whether the explicit ownership proof is still required. This flag is derived
from the stored verification marker; the backend continues to enforce proof
for swap authorization.
`POST /api/v1/wallets/link/challenge` accepts `{chainType: "near", address}` and returns a five-minute
NEP-413 challenge (`challengeId`, `message`, `recipient`, base64 `nonce`). The
wallet signs those exact fields and sends `{challengeId, chainType: "near", proof: {publicKey, signature}}`
to `POST /api/v1/wallets/link/verify`. The shared link service delegates proof
verification to the NEAR verifier; other networks require their own verifier. It
checks that the key currently has full access to the named NEAR account before
reactivating or creating its wallet link. Challenges are user-bound and exact-proof
retries are idempotent while the link remains active and the challenge is retained.
A removed link needs a new proof. Expired challenges are retained for 24 hours,
then cleaned up hourly across users.
Apply `20260928000100-create-wallet-link-challenges.js` before deploying this
API; the previous app version remains compatible with the additional table and
nullable verification marker. Legacy NEAR links have no marker and cannot
authorize swaps until the owner completes the new proof flow.
Disconnecting a browser wallet clears only the local connection; deleting a
wallet link revokes swap authorization until a new proof is completed.

### Add Funds receive instructions

`POST /api/v1/deposits/instructions` requires a bearer-authenticated user and
accepts `{ walletId, assetId, amount }` (a positive decimal string). The wallet must be that user's active primary
link. The backend resolves the current server asset/network, validates wallet
compatibility, and requests a 1Click `dry: false`, `EXACT_INPUT`
quote with an exact atomic amount derived from server token decimals. The origin and destination asset are identical; recipient and refund
both use the selected linked wallet on that asset's network. No client-provided
address, custody mode, or deadline is accepted.

This route requires provider support for the selected same-asset route. Validate
that capability in staging
before rollout. Provider rejection or malformed/expired instructions fail closed;
there is no fabricated address or direct-transfer fallback.
The response carries the wallet, recipient, asset, network, deposit address,
requested amount, minimum received after fees, optional memo, and earliest
provider/request deadline. `timeWhenInactive` is not treated as an expiry. The host displays exact-input and refund guidance along with the memo
and does not issue an address-only QR when a memo is required.

Concurrent requests share one allocation per user/wallet/asset/amount. Completed
results are never cached: a subsequent request obtains a fresh quote because
an earlier exact-input address might already have been used. This process-local
singleflight is not durable idempotency or deposit tracking.
Existing addresses remain governed by their provider deadlines. This endpoint
never signs or sends funds and does not report settlement. Deploy backend before
host; rolling back the host does not cancel already issued provider addresses.

For signed-intent and origin-chain deposit swaps, `POST /api/v1/swaps/prepare` returns a short-lived `preparationId` inside
`executionPackage.payload`. Preparation requires a Privy bearer token and an
active linked wallet matching `signerId` and `authMethod`; an unlinked wallet
receives `SWAP_WALLET_NOT_AUTHORIZED` before signing. Clients must return that
payload unchanged when calling `POST /api/v1/swaps/execute`. Execution requires
a Privy bearer token, an active linked wallet matching `userAddress`, and an
`Idempotency-Key` header containing 8–128 letters, digits, dots, underscores,
colons, or hyphens.
Successful replays return the stored intent hash without resubmitting upstream.
An HTTP 400 from 1Click's signed-intent endpoint is returned as
`ONE_CLICK_SUBMISSION_REJECTED`; the signed intent was rejected and the client
must not describe the response as lost. Other upstream failures return
`ONE_CLICK_UPSTREAM_ERROR` and require status reconciliation before another
attempt. Provider errors are mapped without logging credentials or signed data.
The optional `providerId` on prepare lets the wallet MFE request the 1Click
route explicitly; the backend validates the request and forwards it to that
registered provider.
After submission, the authenticated `GET /api/v1/swaps/status/:preparationId`
endpoint authorizes the preparing account (active wallet ownership for legacy
preparations without an account) and queries 1Click using the stored quote's
deposit address and memo. `intentHash` means 1Click accepted the signed intent;
only a later `SUCCESS` status confirms settlement. The backend's idempotency
claim prevents duplicate submissions through this API, while 1Click controls
the actual spend of the user's Intents balance.
Native NEAR wallet swaps request `depositType: ORIGIN_CHAIN` and
`refundType: ORIGIN_CHAIN`, with `recipientType: DESTINATION_CHAIN` for USDC
paid to the NEAR wallet. An Intents transfer spends only the balance already
held by `intents.near`, not the wallet's native NEAR. Deposit preparations also
receive a stored `preparationId` for authenticated settlement tracking; a wallet
transfer hash is not evidence of swap success. Preparation expiry is capped at
the requested deadline, even if 1Click returns a longer late-deposit window.
Recipient validation applies to self-transfers as well as other recipients.
Amounts remain atomic integer strings and slippage remains in basis points.
No database migration is required for these routing and expiry corrections;
deploy the backend before the coordinated host and wallet MFE updates.

Terminal settlement outcomes are recorded with an audit event and remain
available through the status endpoint if 1Click becomes unavailable. `INTENTS`
and `CONFIDENTIAL_INTENTS` recipients may be NEAR named accounts, NEAR implicit
accounts, or EVM implicit accounts.
Apply the nullable `swap_preparations.settlement_status` migration before deploying
this version. The previous app version can run with the column present; reversing
the migration removes recorded settlement outcomes.

Production secrets and runtime env are injected by the orchestrator when it creates the container. Updating orchestrator env requires a redeploy; restarting an existing container is not enough to apply changed env.

## Branch Flow

Use short-lived task branches from `develop` and open PRs back to `develop`.
Merges to `develop` deploy the staging environment; production releases are
promoted from `develop` to `master`:

```text
develop -> staging environment
master  -> production environment
```

See [docs/ORCHESTRATOR_INTEGRATION.md](./docs/ORCHESTRATOR_INTEGRATION.md) for CI/deploy contract details.

### Active wallet persistence

`WalletLink.isPrimary` is the account's persisted wallet preference. Registration
and session restoration preserve the existing primary, including legacy requests
with `isPrimary: true`; select explicitly with
`PATCH /api/v1/wallets/:walletId/primary`. Registration selects a wallet only when
no active primary exists. Selection, binding and removal lock the user's row.
Removing the primary promotes the oldest active wallet (ID breaks timestamp ties).

`POST /api/v1/wallets` accepts optional `restoreOnly: true` for automatic binding;
it rejects removed links instead of reactivating them. Session-attached wallet
restoration applies the same rule. Explicit binding retains relinking support.
No schema migration is needed. Deploy this protection before the wallet MFE and
host selection-capability updates; provider connection status is never a reason
to change the backend preference.

### Wallet-funded token swaps

Prepare accepts `sourceAssetId` and CAIP-2 `network`. For origin-chain deposits,
the BFF uses the selected quote's `amountIn` (including exact-output requests)
and registered origin metadata to persist versioned `executionPackage.payload.funding`.
It validates destination/memo, wallet network, exact asset identity, token balance,
and native gas/storage reserve before returning a transfer descriptor. Supported
adapters cover NEAR native/NEP-141, registered EVM mainnets through one native/ERC-20
implementation, TON native/jettons, Solana SOL/legacy SPL associated accounts,
and Bitcoin mainnet native BTC. Missing contracts only imply native assets for
explicit known provider route IDs; display symbols are not authoritative.
TON jetton wallets are resolved server-side and checked against owner/master.
NEAR reserves storage plus 100 Tgas; TON reserves 0.01 TON beyond the native
amount or 0.05 TON jetton attachment. Wallet/provider fees may still change.

External EVM and TON signers require stored ownership verification. Their existing
single-use wallet-link challenges validate EIP-191 and TON Connect text signatures,
respectively. TON binds the expected wallet/domain/timestamp/challenge and resolves
the public key from the deployed wallet's on-chain getter; undeployed wallets cannot
complete this proof. TON funding supports origin-chain deposits only.

No schema migration is needed for the additive funding payload. Deploy BFF first,
then MFE, then host advertising `walletFundingVersion: '1.0.0'`. Old clients retain
the native NEAR path. A host rollback disables new token funding without deleting
preparations or disrupting status reconciliation. A quote never bypasses ownership,
funding checks, expiry, confirmation or settlement checks.

The balances API accepts `near:native` explicitly in `assetId` or `assetIds`,
including batches with NEP-141 tokens. It reads the wallet's native NEAR balance
separately from wrapped NEAR; this balance ID does not authorize a provider swap
route. Unknown token IDs remain rejected.

Network balance readers distinguish known balances (including zero) from unavailable
reads. Shared balance and cache processing does not interpret chain-specific errors.
Only a network adapter may establish zero from structured provider evidence; unknown
errors, malformed balances, contract execution failures and RPC outages remain
unavailable. Portfolio refuses to present incomplete reads as a complete total.

The NEAR token reader recognizes an account-bound `UNKNOWN_ACCOUNT` response for
its exact NEP-141 contract as zero. Native wallet failures do not use this rule,
and EVM errors do not inherit NEAR semantics. This balance-only handling does not
authorize a token for execution.

The assets API provides optional `balanceAssetId` for native provider routes.
Explicit SOL/BTC asset balance requests return this same native balance ID,
matching ordinary native balance reads and the host's pre-review funding check.
Cache reads use the same native ID, including stale fallback during provider outages.
The host matches it to native RPC holdings while preserving `assetId` for quotes
and execution. Native classification is backend-owned and never inferred from
a missing contract or display symbol. Provider aliases are resolved once in
`@vodis/cs-assets/one-click`; the registry adapter exposes normalized network and
native-funding identity to application use cases. See AGENT_GUIDE.md §4.2 for
the distinction between backend validation, SDK reuse, and wallet signing.

### Swap UX, indicative previews and History

Apply `20261010000100-add-swap-history.js` before deploying this backend. It adds
nullable preparing-user, display-details and attempt timestamp fields plus a
history index. Old preparations are not backfilled into account History.
Application rollback may leave these additive columns in place. Removing the
migration deletes new recovery metadata and must not be part of an app rollback.

- Public `POST /api/v1/quotes/preview` forces dry indicative Intents pricing and
  allowlisted assets; it returns amounts and a 30-second display lifetime only.
  These estimates exclude destination delivery fees and cannot fund a swap. Dry
  previews accept valid basis-point tolerances; executable preparation enforces
  the configured slippage policy.
- Public `GET /api/v1/swaps/policy` advertises `intentsFundingVersion` and
  `intentsTopUpStatusVersion` for public NEAR Intents funding. Authenticated
  `POST /api/v1/swaps/intents-funding-eligibility` checks `account` and
  `nearSignerPublicKey` against the active wallet link and `intents.near`. It
  returns `{ "data": { "eligible": boolean } }`. Wallets that are ineligible
  can use origin-chain funding. The authenticated prepare request opts in with
  the version and signing key, and the backend rechecks registration before
  returning a top-up.
  Existing public and confidential Intents requests without opt-in retain their
  existing funding behavior.
- Authenticated `GET /api/v1/swaps/:preparationId/intents-top-up` checks the
  original wallet and asset balance independently of quote availability.
  The required `transactionHash` must match the top-up, follow preparation,
  and reach final execution. The status stays pending until a finalized balance
  read is newer than the transaction and receipt blocks. A transaction that the
  RPC node has yet to observe also stays pending. The check is read-only.
- Authenticated `POST /api/v1/swaps/spendable` validates native asset, wallet
  ownership and network and returns an estimated Max after gas/storage reserves.
  EVM reserves twice the sampled self-transfer gas cost; NEAR reserves storage
  and 150 Tgas; TON reserves 0.02 TON. Final preparation still validates the
  actual transfer and may reject if fees change or the real route costs more.
- Authenticated `POST /api/v1/swaps/:preparationId/attempt` records approval or
  submission progress before wallet I/O. It cannot assert settlement success.
- Authenticated `GET /api/v1/swaps/history?before=<timestamp>|<id>` returns up
  to 50 attempted or terminally settled preparations for the preparing user, with stable pagination.
  It never returns execution payloads or signatures. Settlement stores valid
  actual amounts and HTTPS transaction references separately from quote amounts.
- Exact-output quote selection minimizes input; exact-input maximizes output.
  Provider validation errors remain distinguishable from an upstream outage.

Deploy the backend first, then the coordinated wallet MFE and Angular host.
No migration or live transfer is run by the local implementation/test workflow.

### Dynamic catalog and additional wallet families

`GET /api/v1/assets` ingests every valid `/v0/tokens` entry without a symbol or
chain allowlist. Refreshes are coalesced. `meta.stale` explicitly marks fallback
catalog data; stale metadata cannot authorize a quote or prepare request.
`sourceNetwork` and `balanceAssetId` are backend-owned mappings. A catalog entry
alone does not promise a connected-wallet adapter, configured RPC, or liquidity.
Unknown future destination formats fail closed until a validator is registered.

The EVM adapter adds Berachain, Monad, XLayer, Plasma, ADI, Robinhood, HyperEVM,
and Abstract through network configuration. HyperCore is a separate destination,
not an EVM funding alias. Every enabled EVM RPC verifies its actual chain ID.
Solana uses `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, verifies mainnet genesis,
and binds the recent blockhash to a transfer reconstructed by Phantom. The BFF
checks mint program/decimals, associated-token balance, fees and account rent.
Token-2022 extensions and non-associated token source accounts are not yet funded.

Bitcoin uses `bip122:000000000019d6689c085ae165831e93`. Configure the optional
backend-only `BITCOIN_ESPLORA_URL` to enable balance/fee preparation; it must be
HTTPS without redirects, URL credentials or a query string. The adapter verifies
the genesis block, uses confirmed UTXOs and estimates a conservative fee reserve.
UniSat selects spendable coins and displays the final fee. Bitcoin forks need
separate network/provider/wallet integration; they are not inferred from BTC.
No external deposit-address fallback is offered for unconnected source chains.
Solana Ed25519 and Bitcoin BIP-322 proofs use the existing authenticated,
single-use wallet-link protocol. Addresses remain case-sensitive.

Receiving support is independent of the source adapter. `destinationMemo` is an
optional canonical XRP uint32 destination tag, distinct from `depositMemo`.
It survives quote, preparation, persisted execution metadata and review. An
X-address cannot also supply a separate tag. Memo fields on other networks are
rejected rather than silently dropped. Destination validation additionally covers
Movement, Fogo and Quantus (SS58 prefix 189 with checksum).

Deploy BFF, then MFE, then host. XRP tags require MFE `destinationMemoVersion`
`1.0.0`. New RPC configuration is an operator action, not part of this code change.
The CommonJS backend pins `rpc-websockets`' UUID dependency to compatible v11;
UUID v14 is ESM-only and cannot load through the current Jest/CommonJS pipeline.

### Provider request diagnostics

Provider logs emit structured `provider_request` records with an allowlisted
provider/operation, HTTP status, duration in milliseconds, generated request ID
and outcome (`success`, `rejected`, `rate_limited`, `upstream_unavailable`,
`timeout`, `cancelled`, or `transport_error`). Market-history fallbacks emit
`market_history_fallback` with the provider and `empty`/`error` reason. HTTP
responses expose the generated `X-Request-Id`; concurrent requests do not share
mutable Axios defaults. No request/response bodies, URL paths/queries, client
correlation values, credentials or signed payloads are logged. Custom provider
hosts are labeled `other`. Update log queries from the old text format when
rolling out; rollback restores that format. No schema or secret changes.

### External data availability

The backend owns caching, request coalescing and outage backoff for external
asset catalogs and market history. Stale catalog data is marked explicitly and
cannot authorize quotes or swap preparation. Market history is display data;
provider failures retain the existing fallback behavior and never trigger
transaction resubmission.

Chain balance RPC reads coalesce identical in-flight batches by network and
request parameters; completed results are not retained by the RPC layer.
HTTP 429 immediately cools down that endpoint for at least the configured
cooldown across configured networks and honors a longer `Retry-After` (seconds or
HTTP date), allowing the configured backup to serve reads. Exhausted providers still produce incomplete
balances. JSON-RPC limit errors also trigger cooldown even when HTTP succeeds.
Concurrent failures preserve the longest rate-limit delay, and a late success
cannot cancel an active cooldown. Numeric provider error codes alone are not
universal rate-limit evidence. Provider rate limits may still require an
operator-managed capacity or endpoint change.

Explicit catalog native EVM and TON routes use native balance reads and canonical
holding identities; missing token contracts alone never imply a native asset.
Partial balance responses include `meta.issues` with safe `network`, `code`, and
`message` fields. RPC codes distinguish rate limits, timeouts, missing configuration,
and unavailability; cooldown retains the last sanitized failure reason. Provider
payloads and credential-bearing URLs are never included in these diagnostics.

### Agent OAuth clients (MCP)

External agents use public-client OAuth with PKCE or device authorization to
access the read-only MCP resource. See [agent portfolio integration](docs/integration/agent-portfolio.md)
for client metadata requirements, consent identity, admission limits, migration
and rollout compatibility.

### Additional read-only balance families

Assets expose additive `balanceNetwork` independently from `sourceNetwork`.
Clients send this value with explicit catalog `assetIds` to the authenticated
balances API. Existing source networks retain their identifiers; additional
families use the application namespace `oneclick:<blockchain>`. This metadata
does not enable ownership proofs, wallet connection, signing or funding.

`PublicChainBalancesService` reads Stellar Horizon, HyperCore HIP-1 spot state,
Aptos/Movement views, Sui GraphQL, XRP validated ledgers, Cardano Koios, Fogo,
Starknet, TRON and transparent BCH/Dash/Dogecoin/Litecoin/Zcash Blockchair
address balances. Reads are address-scoped: UTXO results do not aggregate an
HD wallet's other addresses or shielded funds. HyperCore ERC-20 routes require
a separately verified token mapping and are not inferred from their symbols.
Aleo/Miden report wallet-assisted access required; Pearl/Quantus currently
report unsupported. These outcomes are partial responses, never fabricated zero.

Configure all backend provider roots in `CHAIN_RPC_ENDPOINTS_JSON`, keyed by
`balanceNetwork`: for example `eip155:56`, `near:mainnet`,
`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`,
`bip122:000000000019d6689c085ae165831e93`, `ton:mainnet`, or `oneclick:stellar`.
Each value is an ordered array of `{ "alias": "primary", "url": "https://..." }`.
EVM/NEAR/Solana and additional readers accept one to four endpoints; Bitcoin
and TON accept exactly one (their existing adapters do not implement failover).
The network selects the adapter protocol: Horizon root, Aptos `/v1`, Koios
`/api/v1`, Sui GraphQL endpoint, Hyperliquid root, Bitcoin Esplora root or
Toncenter-compatible root. These are not interchangeable EVM RPC URLs.

Invalid configuration fails startup. Only EVM/NEAR/Solana identity probes run
at startup; other adapters check their responses during requests. HTTPS and
no basic authentication are required (JSON-RPC alone allows localhost HTTP
outside production). Non-JSON-RPC roots also reject queries and fragments.
These readers reject redirects. Toncenter API keys remain separate credentials
and are sent only to the original network-specific Toncenter origin, never a
custom gateway; configure custom authentication at an approved gateway.
TON ownership proofs and Jetton funding address lookups continue to use the
original Toncenter endpoints. The configured TON root serves balance reads.

During migration, a canonical network entry takes precedence. Absent entries
for additional readers fall back to legacy slug-keyed `BALANCE_PROVIDERS_JSON`;
Bitcoin falls back to `BITCOIN_ESPLORA_URL`, and TON to its previous defaults.
EVM/NEAR legacy URL variables apply only when the entire canonical map is absent,
as before. Invalid canonical entries never fall back. Keep legacy values for
rollback, but maintain endpoint changes in the canonical map after migration.

Adapters verify network identity where the protocol exposes it, preserve atomic
precision, coalesce in-flight reads, cap response size/time, and fail over with
HTTP 429 cooldown. Missing configuration and malformed/upstream responses
produce safe diagnostics. An absent asset means zero only after a valid complete
account list proves absence. Native route aliases are coalesced before refresh
so fresh and cached responses do not double-count holdings.

Release the SDK addition first, then pin its exact released version and regenerate
the backend lockfile. Packed SDK validation alone is not a deployable consumer
release. Deploy the centralized-config backend before extending the existing
`CHAIN_RPC_ENDPOINTS_JSON` value: older images reject the new network keys.
The existing orchestrator declaration already injects this key; no additional
`BALANCE_PROVIDERS_JSON` declaration is needed. Follow the orchestrator's
[provider runbook](https://github.com/vodis/cs_orchestrator/blob/main/docs/runbook/17_backend-rpc-providers.md)
for the operator-only merge and redeployment, then check authenticated balance
reads as well as health. No database migration is required. Before rolling back
to an older image, restore its compatible endpoint map while preserving unrelated
Vault keys; never deploy that image with the extended map.
