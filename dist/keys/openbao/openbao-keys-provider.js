import { Buffer } from 'node:buffer';
import { importJWK } from 'jose';
import { CustomError, singleFlight } from '@salamandradevs/tools/shared';
import { loadEnvVariables } from '@salamandradevs/tools/node';
import { openBaoSigningKeysConfigSchema } from './schema.js';
import { openBaoErrorResponseSchema } from './schema.js';
import { openBaoKvReadResponseSchema } from './schema.js';
import { openBaoTransitSignResponseSchema } from './schema.js';
import { validateSigningKeyState } from '../validation.js';
/** Number of ES256 signature bytes, as the concatenated `r||s` pair JWT requires. */
const ES256_SIGNATURE_BYTES = 64;
/**
 * Durable OpenBao-backed keys provider that signs with Transit and verifies locally.
 *
 * @remarks
 * Private signing keys never enter this process. OpenBao holds the private material and
 * performs signatures; the signing keys document records which key is active and which
 * retired keys are still verifiable. An operator owns that document and the signing keys it
 * names.
 *
 * It hands a consumer a signer bound to the active key, resolves a public key by `kid` for
 * verification, and lists the public keys eligible for JWKS publication. Its token needs
 * only `read` on the document path and `update` on the signing path; see
 * `docs/en/howto/openbao/README.md` for how keys are provisioned and rotated.
 *
 * Operationally: every signature costs one OpenBao call, so an unreachable or sealed
 * OpenBao stops all issuance. Verification of already-signed credentials is served from the
 * in-process snapshot with no network call, so they survive an outage that blocks new
 * ones.
 * @group Keys
 * @category Key Providers
 */
export class OpenBaoKeysProvider {
    config;
    algorithm;
    refreshCooldownSecs;
    /** Last validated signing key state, projected for verification and JWKS reads. */
    snapshot = null;
    /** Single-flight wrapper over refreshSnapshot; concurrent callers share one document read. */
    synchronize = singleFlight(() => this.refreshSnapshot());
    /** OpenBao origin taken from the configured `baoAddr`. */
    baseUrl;
    /** Runtime OpenBao token read from `BAO_TOKEN`. */
    token;
    /**
     * @param config - Validated OpenBao key namespace and request policy configuration.
     * @param algorithm - JOSE algorithm enforced for all signing keys.
     * @param refreshCooldownSecs - Minimum time between two re-reads of the lifecycle
     *   document triggered by an unknown `kid`; it bounds how often a verification miss may
     *   synchronize the snapshot from OpenBao.
     * @throws {CustomError} ENV_VAR_ERROR when `BAO_TOKEN` is missing or blank.
     */
    constructor(config, algorithm, refreshCooldownSecs) {
        this.config = config;
        this.algorithm = algorithm;
        this.refreshCooldownSecs = refreshCooldownSecs;
        // The address is plain configuration; only the token is resolved from the environment,
        // through the schema field marked `meta.env`.
        const { baoToken } = loadEnvVariables(openBaoSigningKeysConfigSchema);
        this.baseUrl = config.baoAddr;
        this.token = baoToken;
    }
    /**
     * Loads the signing keys document and publishes the first snapshot.
     *
     * @group Keys
     * @category Key Providers
     * @returns Completed provider initialization.
     * @throws {CustomError} KEYS_PROVIDER_ERROR when no signing keys document exists or it
     *   violates its invariants.
     * @throws {CustomError} EXTERNAL_API_ERROR when OpenBao is unreachable or answers
     *   unusably.
     */
    async initialize() {
        // Bootstrap depends on this method by name through the ISigningKeyProvider contract. It runs
        // the first synchronize, which loads the signing keys document and publishes the snapshot;
        // an absent document is a provisioning failure, not a first run.
        await this.synchronize();
    }
    /**
     * Selects the active key and returns a signer bound to that key.
     *
     * @group Keys
     * @category Key Providers
     * @returns Provider-neutral signing capability.
     * @throws {CustomError} KEYS_PROVIDER_ERROR when durable state has no usable active key.
     */
    async getCurrentSigner() {
        // Runs once per access token issued. The synchronize lets a replica pick up a key the
        // operator promoted without waiting for a restart.
        await this.synchronize();
        const snapshot = await this.currentSnapshot();
        const activeKey = snapshot.state.keys.find((entry) => entry.status === 'active');
        if (!activeKey) {
            throw new CustomError({
                name: 'KEYS_PROVIDER_ERROR',
                message: 'No active signing key is available'
            });
        }
        // Bind the handle to this one `activeKey`: the `kid` returned and the `providerKeyId` the
        // sign closure captures come from the same entry, so they are a matched pair. A later
        // synchronize may promote a different key, but this handle still signs with the key named by
        // the `kid` the caller stamps into the JWT header, so the two can never disagree.
        return {
            kid: activeKey.kid,
            algorithm: this.algorithm,
            sign: async (input) => this.signWithTransit(activeKey.providerKeyId, input)
        };
    }
    /**
     * Resolves one eligible public key by exact key identifier.
     *
     * @group Keys
     * @category Key Providers
     * @param kid - Key identifier carried with the signature.
     * @returns Public verification key, or null for an unknown or expired key.
     * @throws {CustomError} EXTERNAL_API_ERROR when a synchronize is due but OpenBao prevents
     *   it, so an outage is never reported as an unknown key.
     */
    async getPublicKey(kid) {
        // Runs once per bearer token verified, and normally answered entirely from the in-process
        // snapshot. That is why verification survives an OpenBao outage while issuance does not.
        let snapshot = await this.currentSnapshot();
        let cachedKey = snapshot.byKid.get(kid);
        // An unknown `kid` usually means the operator rotated and this replica has not caught up, so
        // synchronizing (re-reading the signing keys document) could pick up the new key. The
        // synchronize runs only once the snapshot is older than its cache age; while the snapshot is
        // still fresh, a miss returns null without calling OpenBao. That caps synchronizes at one
        // per cache-age window, so a flood of unknown `kid`s (forged or stale) cannot turn into one
        // OpenBao request per request.
        if (!cachedKey && Date.now() - snapshot.loadedAt >= this.refreshCooldownSecs * 1000) {
            await this.synchronize();
            snapshot = await this.currentSnapshot();
            cachedKey = snapshot.byKid.get(kid);
        }
        if (!cachedKey) {
            return null;
        }
        // Only retired entries carry `verifyUntil`. Refuse an expired one even when the operator
        // has not yet removed it, so the overlap window is honoured to the second.
        if (cachedKey.verifyUntil && Date.parse(cachedKey.verifyUntil) <= Date.now()) {
            return null;
        }
        return cachedKey.key;
    }
    /**
     * Synchronizes, then lists the keys currently eligible for JWKS publication.
     *
     * @group Keys
     * @category Key Providers
     * @returns Retained public JSON Web Keys.
     * @throws {CustomError} EXTERNAL_API_ERROR when OpenBao prevents the synchronize, so a
     *   stale snapshot is never served as though it had succeeded.
     */
    async listPublicKeys() {
        // Backs `GET /.well-known/jwks.json`. Synchronizing here is what lets every replica publish
        // a key the operator added, which is a precondition for that key ever being promoted safely.
        await this.synchronize();
        const snapshot = await this.currentSnapshot();
        return snapshot.keys;
    }
    /**
     * Returns the published snapshot, synchronizing once if none has been built yet.
     *
     * @returns The most recently published projection of durable signing key state.
     * @throws {CustomError} KEYS_PROVIDER_ERROR when a synchronize completed without
     *   publishing.
     */
    async currentSnapshot() {
        if (!this.snapshot) {
            await this.synchronize();
        }
        // Reaching here without a snapshot would mean a synchronize returned without publishing,
        // which no path does. Failing loudly beats handing callers an empty key set.
        if (!this.snapshot) {
            throw new CustomError({
                name: 'KEYS_PROVIDER_ERROR',
                message: 'Signing-key snapshot is unavailable'
            });
        }
        return this.snapshot;
    }
    /**
     * Reads the signing keys document and rebuilds the published snapshot; the work each
     * synchronize performs.
     *
     * @returns Completed synchronize with a freshly published snapshot.
     * @throws {CustomError} KEYS_PROVIDER_ERROR when no signing keys document exists.
     */
    async refreshSnapshot() {
        const state = await this.readSigningKeyState();
        // The operator provisions the first key and this document. Creating one here would mint a
        // signing key nobody asked for and invalidate every token already in circulation.
        if (!state) {
            throw new CustomError({
                name: 'KEYS_PROVIDER_ERROR',
                message: `No lifecycle document at '${this.config.kvMount}/${this.config.statePath}'. ` +
                    `Provision the first signing key and its document before starting the service; ` +
                    `see docs/en/howto/openbao/README.md`
            });
        }
        await this.publishSnapshot(state);
    }
    /**
     * Signs one exact JWS signing input with a captured signing key.
     *
     * @param providerKeyId - Signing key name captured when the signer was selected.
     * @param input - Exact JWS signing input bytes to sign.
     * @returns Raw 64-byte ES256 signature.
     * @throws {CustomError} EXTERNAL_API_ERROR when OpenBao signs with an unpublished version
     *   or returns a signature of the wrong length.
     */
    async signWithTransit(providerKeyId, input) {
        const response = await this.request('sign', `/v1/${this.config.transitMount}/sign/${providerKeyId}`, {
            method: 'POST',
            body: JSON.stringify({
                // `prehashed: false` leaves the SHA-256 to OpenBao, so this process never handles even
                // a digest. `marshaling_algorithm: 'jws'` asks for the concatenated `r||s` form JWT
                // requires, URL-safe base64 encoded, instead of the ASN.1 form OpenSSL uses.
                input: Buffer.from(input).toString('base64'),
                hash_algorithm: 'sha2-256',
                prehashed: false,
                marshaling_algorithm: 'jws'
            })
        }, openBaoTransitSignResponseSchema);
        return this.parseTransitSignature(response.data.signature, providerKeyId);
    }
    /**
     * Reads and validates the signing keys document, or reports its absence.
     *
     * @returns Validated state, or null when no document exists.
     * @throws {CustomError} KEYS_PROVIDER_ERROR when the document exists but is not a signing
     *   keys document, or violates a signing key invariant.
     */
    async readSigningKeyState() {
        try {
            const response = await this.request('read-state', `/v1/${this.config.kvMount}/data/${this.config.statePath}`, { method: 'GET' }, openBaoKvReadResponseSchema);
            const state = response.data.data.state;
            // The document exists but holds something else, so something other than this service owns
            // that KV path. Say what was found rather than reporting a generic validation failure.
            if (!state || typeof state !== 'object') {
                const present = Object.keys(response.data.data).join(', ') || 'none';
                throw new CustomError({
                    name: 'KEYS_PROVIDER_ERROR',
                    message: `KV document '${this.config.kvMount}/${this.config.statePath}' (version ` +
                        `${String(response.data.metadata.version)}) holds no 'state' key; present keys: ` +
                        `${present}. See docs/en/howto/openbao/README.md`
                });
            }
            let validated;
            try {
                validated = validateSigningKeyState(state, this.algorithm);
            }
            catch (error) {
                // Keep a classified failure as-is; only a raw parse error needs wrapping.
                if (error instanceof CustomError) {
                    throw error;
                }
                throw new CustomError({
                    name: 'KEYS_PROVIDER_ERROR',
                    message: 'OpenBao lifecycle state is invalid',
                    cause: error
                });
            }
            return validated;
        }
        catch (error) {
            // Absence is reported to the caller, which turns it into a provisioning error. Note this
            // is 404 only for a path the policy permits; a path outside the policy answers 403 and
            // correctly propagates as a transport failure.
            if (this.failureCause(error)?.status === 404) {
                return null;
            }
            throw error;
        }
    }
    /**
     * Projects validated state into the in-memory snapshot that serves verification and JWKS.
     *
     * @param state - Validated signing key state to project.
     * @returns Completed snapshot publication.
     * @throws {CustomError} KEYS_PROVIDER_ERROR when an entry holds a non-public JWK.
     */
    async publishSnapshot(state) {
        const keys = [];
        const byKid = new Map();
        // Build into locals, not into `this.snapshot`. A failed import part-way through then leaves
        // the previous snapshot serving traffic instead of exposing a half-built key set to
        // concurrent verification calls.
        for (const entry of state.keys) {
            // Past its verification deadline: drop it from JWKS now, even though the operator has not
            // yet removed the entry.
            if (entry.verifyUntil && Date.parse(entry.verifyUntil) <= Date.now()) {
                continue;
            }
            const imported = await importJWK(entry.publicJwk, this.algorithm);
            // `importJWK` returns bytes for symmetric keys. Reaching that here would mean secret
            // material sat in a document that is published to the world.
            if (imported instanceof Uint8Array) {
                throw new CustomError({
                    name: 'KEYS_PROVIDER_ERROR',
                    message: 'OpenBao lifecycle state contains a non-public JWK'
                });
            }
            keys.push(entry.publicJwk);
            byKid.set(entry.kid, {
                key: imported,
                status: entry.status,
                verifyUntil: entry.verifyUntil
            });
        }
        // Single assignment, so readers move from one complete snapshot to the next.
        this.snapshot = { loadedAt: Date.now(), state, keys, byKid };
    }
    /**
     * Parses a Transit sign response into the raw ES256 signature bytes.
     *
     * @param marshaledSignature - Raw `signature` string returned by Transit's sign endpoint.
     * @param providerKeyId - Transit key name, named in the error when the version is
     *   unexpected.
     * @returns Raw 64-byte ES256 signature.
     * @throws {CustomError} EXTERNAL_API_ERROR when Transit signed with an unpublished key
     *   version or returned a signature of the wrong length.
     */
    parseTransitSignature(marshaledSignature, providerKeyId) {
        // Transit returns the signature as `vault:v<version>:<base64url r||s>`. Parse that shape to
        // separate the two parts: group 1 is the key version that produced the signature, group 2
        // is the marshaled signature payload. The version is checked next; group 2 is decoded below.
        //
        // Only version 1 is expected: the provisioning procedure creates one key per rotation and
        // never rotates versions inside a key, so only version 1 has a public half in JWKS. Any
        // other version means someone rotated the key in place, and the resulting token would be
        // unverifiable.
        const marshaled = /^vault:v(\d+):(.+)$/.exec(marshaledSignature);
        if (!marshaled || marshaled[1] !== '1') {
            throw new CustomError({
                name: 'EXTERNAL_API_ERROR',
                message: `OpenBao signed with an unpublished key version for '${providerKeyId}'`
            });
        }
        const signature = Buffer.from(marshaled[2], 'base64url');
        // A correct ES256 signature is exactly two 32-byte integers. A different length means the
        // marshaling was not what was asked for, and jose would reject the token later anyway.
        if (signature.byteLength !== ES256_SIGNATURE_BYTES) {
            throw new CustomError({
                name: 'EXTERNAL_API_ERROR',
                message: 'OpenBao returned an invalid ES256 signature'
            });
        }
        return signature;
    }
    /**
     * Performs one OpenBao HTTP call and converts every failure into a classified
     * `CustomError`.
     *
     * @param operation - Short label naming the step, retained in the error cause.
     * @param path - Absolute OpenBao API path, including the `/v1` prefix.
     * @param init - Method and body for the request.
     * @param schema - Optional response schema; the body is validated when one is supplied.
     * @param schema.parse - Validator applied to the parsed response body.
     * @returns The validated response body, or the raw body when no schema is supplied.
     * @throws {CustomError} EXTERNAL_API_ERROR on any transport failure, timeout, or
     *   non-success status.
     */
    async request(operation, path, init, schema) {
        // The single place OpenBao transport lives; only two call sites reach it, a state read and
        // a signature.
        const controller = new AbortController();
        const timeout = setTimeout(() => {
            controller.abort();
        }, this.config.requestTimeoutMs);
        try {
            const response = await fetch(`${this.baseUrl}${path}`, {
                ...init,
                signal: controller.signal,
                headers: {
                    'content-type': 'application/json',
                    'x-vault-token': this.token
                }
            });
            // A failure body may not be JSON at all; that must not throw before the status has been
            // classified below.
            const raw = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw this.failure(operation, path, response.status, raw);
            }
            // Validate against the schema when one is supplied; OpenBao shapes differ between
            // endpoints in ways easy to assume wrongly. A schemaless call returns the raw body as `T`.
            return schema ? schema.parse(raw) : raw;
        }
        catch (error) {
            // Already classified by `failure`; keep its status.
            if (error instanceof CustomError) {
                throw error;
            }
            // The request never completed: a timeout, DNS failure, refused connection, or a schema
            // rejection. There is no status to classify, so the cause carries the original error.
            throw new CustomError({
                name: 'EXTERNAL_API_ERROR',
                message: `OpenBao ${operation} request to ${path} failed`,
                cause: { operation, path, error }
            });
        }
        finally {
            clearTimeout(timeout);
        }
    }
    /**
     * Classifies one non-success OpenBao status into an actionable error.
     *
     * @param operation - Short label naming the step.
     * @param path - Absolute OpenBao API path that failed.
     * @param status - HTTP status OpenBao returned.
     * @param raw - Parsed response body, consulted only for its sanitized error list.
     * @returns The classified error, for the caller to throw.
     */
    failure(operation, path, status, raw) {
        const parsed = openBaoErrorResponseSchema.safeParse(raw);
        const errors = parsed.success ? parsed.data.errors : [];
        let detail = `status ${String(status)}`;
        if (status === 503) {
            // 503 covers both a sealed instance and a node that is not active. The remedies differ,
            // so consult the message rather than reporting one for the other.
            detail = errors.some((message) => message.toLowerCase().includes('sealed'))
                ? 'the instance is sealed; unseal it to restore signing'
                : 'the instance is sealed or has no active node';
        }
        else if (status === 403) {
            // 403 is returned for an expired or revoked token and for a policy missing a capability
            // alike. The service needs `read` on the state path and `update` on `transit/sign/*`.
            detail =
                'the token was rejected; it has expired, been revoked, or its policy lacks a capability on this path';
        }
        else if (status === 429) {
            detail = 'the request was rate limited by a quota';
        }
        // The response body can name mounts, policies and paths, so only the status category and
        // the path this service already knows are allowed into the message.
        return new CustomError({
            name: 'EXTERNAL_API_ERROR',
            message: `OpenBao ${operation} request to ${path} failed: ${detail}`,
            cause: { operation, path, status }
        });
    }
    /**
     * Narrows an unknown error to the structured cause this class attaches to its failures.
     *
     * @param error - Error to inspect.
     * @returns The cause when the error came from this provider's transport, else undefined.
     */
    failureCause(error) {
        if (!(error instanceof CustomError) ||
            typeof error.cause !== 'object' ||
            error.cause === null) {
            return undefined;
        }
        return error.cause;
    }
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoib3BlbmJhby1rZXlzLXByb3ZpZGVyLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vLi4vLi4vc3JjL2tleXMvb3BlbmJhby9vcGVuYmFvLWtleXMtcHJvdmlkZXIudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6IkFBQUEsT0FBTyxFQUFFLE1BQU0sRUFBRSxNQUFNLGFBQWEsQ0FBQztBQUVyQyxPQUFPLEVBQUUsU0FBUyxFQUFFLE1BQU0sTUFBTSxDQUFDO0FBQ2pDLE9BQU8sRUFBRSxXQUFXLEVBQUUsWUFBWSxFQUFFLE1BQU0sOEJBQThCLENBQUM7QUFDekUsT0FBTyxFQUFFLGdCQUFnQixFQUFFLE1BQU0sNEJBQTRCLENBQUM7QUFHOUQsT0FBTyxFQUFFLDhCQUE4QixFQUFFLE1BQU0sYUFBYSxDQUFDO0FBQzdELE9BQU8sRUFBRSwwQkFBMEIsRUFBRSxNQUFNLGFBQWEsQ0FBQztBQUN6RCxPQUFPLEVBQUUsMkJBQTJCLEVBQUUsTUFBTSxhQUFhLENBQUM7QUFDMUQsT0FBTyxFQUFFLGdDQUFnQyxFQUFFLE1BQU0sYUFBYSxDQUFDO0FBQy9ELE9BQU8sRUFBRSx1QkFBdUIsRUFBRSxNQUFNLGtCQUFrQixDQUFDO0FBVzNELHFGQUFxRjtBQUNyRixNQUFNLHFCQUFxQixHQUFXLEVBQUUsQ0FBQztBQUV6Qzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0FvQkc7QUFDSCxNQUFNLE9BQU8sbUJBQW1CO0lBc0JYO0lBQ0E7SUFDQTtJQXZCbkIsbUZBQW1GO0lBQzNFLFFBQVEsR0FBOEIsSUFBSSxDQUFDO0lBRW5ELDhGQUE4RjtJQUM3RSxXQUFXLEdBQUcsWUFBWSxDQUFDLEdBQUcsRUFBRSxDQUFDLElBQUksQ0FBQyxlQUFlLEVBQUUsQ0FBQyxDQUFDO0lBRTFFLDBEQUEwRDtJQUN6QyxPQUFPLENBQVM7SUFFakMsbURBQW1EO0lBQ2xDLEtBQUssQ0FBUztJQUUvQjs7Ozs7OztPQU9HO0lBQ0gsWUFDbUIsTUFBZ0MsRUFDaEMsU0FBa0IsRUFDbEIsbUJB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