import { z } from 'zod';
/**
 * OpenBao key namespace, request policy, and connection schema.
 *
 * - TransitMount: Transit secrets-engine mount.
 * - KvMount: KV v2 secrets-engine mount.
 * - StatePath: KV path containing lifecycle state.
 * - KeyNamePrefix: Prefix for provider-managed Transit keys.
 * - RequestTimeoutMs: Deadline applied to every OpenBao HTTP request.
 * - RefreshCooldownSecs: Minimum time between two re-reads of the lifecycle document
 *   triggered by an unknown `kid`.
 * - BaoAddr: OpenBao origin without embedded credentials; a deployment setting written in the
 *   configuration file.
 * - BaoToken: Runtime OpenBao token; a secret, read from `BAO_TOKEN`.
 *
 * @remarks
 * Only `baoToken` is marked `.meta({ env })`, so `loadEnvVariables` resolves it from
 * `BAO_TOKEN` and hands the value to the provider; the configuration file holds only its
 * placeholder, so the token never appears in the config object. `baoAddr` locates a backing
 * service rather than carrying a secret, so it is configuration like any other address and
 * varies per deployment file.
 */
export const openBaoSigningKeysConfigSchema = z
    .object({
    transitMount: z.string().min(1),
    kvMount: z.string().min(1),
    statePath: z.string().min(1),
    keyNamePrefix: z.string().min(1),
    requestTimeoutMs: z.number().int().positive().default(10_000),
    refreshCooldownSecs: z.number().int().positive(),
    baoAddr: z.url({ error: 'is required and must be a URL' }),
    baoToken: z
        .string({ error: 'is required' })
        .min(1, 'must not be empty')
        .meta({ env: 'BAO_TOKEN' })
})
    .strict();
/**
 * KV v2 lifecycle-state read response schema.
 *
 * - Data: KV envelope carrying the stored document and its version metadata.
 *
 * @remarks
 * OpenBao wraps every logical response in an envelope carrying `request_id`, `lease_id`,
 * `lease_duration`, `renewable`, `warnings`, `wrap_info`, `auth` and `mount_type`, and the
 * version metadata adds `created_time`, `custom_metadata`, `deletion_time` and `destroyed`.
 * None of these response schemas may be `strict`, because those unmodelled fields are
 * always present. Verified against OpenBao 2.7.0.
 */
export const openBaoKvReadResponseSchema = z.object({
    data: z.object({
        data: z.record(z.string(), z.unknown()),
        metadata: z.object({ version: z.number().int().positive() })
    })
});
/**
 * Transit signing response schema.
 *
 * - Data: JWS-formatted signature returned by Transit.
 */
export const openBaoTransitSignResponseSchema = z.object({
    data: z.object({ signature: z.string().min(1) })
});
/**
 * OpenBao error response schema.
 *
 * - Errors: Sanitized error messages returned by OpenBao.
 */
export const openBaoErrorResponseSchema = z.object({ errors: z.array(z.string()) });
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic2NoZW1hLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vLi4vLi4vc3JjL2tleXMvb3BlbmJhby9zY2hlbWEudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6IkFBQUEsT0FBTyxFQUFFLENBQUMsRUFBRSxNQUFNLEtBQUssQ0FBQztBQUV4Qjs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7R0FvQkc7QUFDSCxNQUFNLENBQUMsTUFBTSw4QkFBOEIsR0FBRyxDQUFDO0tBQzVDLE1BQU0sQ0FBQztJQUNOLFlBQVksRUFBRSxDQUFDLENBQUMsTUFBTSxFQUFFLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztJQUMvQixPQUFPLEVBQUUsQ0FBQyxDQUFDLE1BQU0sRUFBRSxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUM7SUFDMUIsU0FBUyxFQUFFLENBQUMsQ0FBQyxNQUFNLEVBQUUsQ0FBQyxHQUFHLENBQUMsQ0FBQyxDQUFDO0lBQzVCLGFBQWEsRUFBRSxDQUFDLENBQUMsTUFBTSxFQUFFLENBQUMsR0FBRyxDQUFDLENBQUMsQ0FBQztJQUNoQyxnQkFBZ0IsRUFBRSxDQUFDLENBQUMsTUFBTSxFQUFFLENBQUMsR0FBRyxFQUFFLENBQUMsUUFBUSxFQUFFLENBQUMsT0FBTyxDQUFDLE1BQU0sQ0FBQztJQUM3RCxtQkFBbUIsRUFBRSxDQUFDLENBQUMsTUFBTSxFQUFFLENBQUMsR0FBRyxFQUFFLENBQUMsUUFBUSxFQUFFO0lBQ2hELE9BQU8sRUFBRSxDQUFDLENBQUMsR0FBRyxDQUFDLEVBQUUsS0FBSyxFQUFFLCtCQUErQixFQUFFLENBQUM7SUFDMUQsUUFBUSxFQUFFLENBQUM7U0FDUixNQUFNLENBQUMsRUFBRSxLQUFLLEVBQUUsYUFBYSxFQUFFLENBQUM7U0FDaEMsR0FBRyxDQUFDLENBQUMsRUFBRSxtQkFBbUIsQ0FBQztTQUMzQixJQUFJLENBQUMsRUFBRSxHQUFHLEVBQUUsV0FBVyxFQUFFLENBQUM7Q0FDOUIsQ0FBQztLQUNELE1BQU0sRUFBRSxDQUFDO0FBRVo7Ozs7Ozs7Ozs7O0dBV0c7QUFDSCxNQUFNLENBQUMsTUFBTSwyQkFBMkIsR0FBRyxDQUFDLENBQUMsTUFBTSxDQUFDO0lBQ2xELElBQUksRUFBRSxDQUFDLENBQUMsTUFBTSxDQUFDO1FBQ2IsSUFBSSxFQUFFLENBQUMsQ0FBQyxNQUFNLENBQUMsQ0FBQyxDQUFDLE1BQU0sRUFBRSxFQUFFLENBQUMsQ0FBQyxPQUFPLEVBQUUsQ0FBQztRQUN2QyxRQUFRLEVBQUUsQ0FBQyxDQUFDLE1BQU0sQ0FBQyxFQUFFLE9BQU8sRUFBRSxDQUFDLENBQUMsTUFBTSxFQUFFLENBQUMsR0FBRyxFQUFFLENBQUMsUUFBUSxFQUFFLEVBQUUsQ0FBQztLQUM3RCxDQUFDO0NBQ0gsQ0FBQyxDQUFDO0FBRUg7Ozs7R0FJRztBQUNILE1BQU0sQ0FBQyxNQUFNLGdDQUFnQyxHQUFHLENBQUMsQ0FBQyxNQUFNLENBQUM7SUFDdkQsSUFBSSxFQUFFLENBQUMsQ0FBQyxNQUFNLENBQUMsRUFBRSxTQUFTLEVBQUUsQ0FBQyxDQUFDLE1BQU0sRUFBRSxDQUFDLEdBQUcsQ0FBQyxDQUFDLENBQUMsRUFBRSxDQUFDO0NBQ2pELENBQUMsQ0FBQztBQUVIOzs7O0dBSUc7QUFDSCxNQUFNLENBQUMsTUFBTSwwQkFBMEIsR0FBRyxDQUFDLENBQUMsTUFBTSxDQUFDLEVBQUUsTUFBTSxFQUFFLENBQUMsQ0FBQyxLQUFLLENBQUMsQ0FBQyxDQUFDLE1BQU0sRUFBRSxDQUFDLEVBQUUsQ0FBQyxDQUFDIn0=