import assert from "node:assert/strict";
import test from "node:test";
import { DEV_REF, PRODUCTION_REF, validateDevContext, buildSeedSQL } from "../scripts/seed-dev-loyalty.mjs";

const context = { branch: "founder-v2", linkedRef: DEV_REF, host: `db.${DEV_REF}.supabase.co`,
  user: "postgres", port: "5432", database: "postgres", ownerUserId: "11111111-1111-4111-8111-111111111111" };
test("accepts only pinned DEV admin direct/session-pooler contexts", () => {
  validateDevContext(context);
  validateDevContext({ ...context, host: "aws-0-eu-central-1.pooler.supabase.com", user: `cli_login_postgres.${DEV_REF}` });
});
for (const [label, patch] of Object.entries({
  production: { host: `db.${PRODUCTION_REF}.supabase.co` }, productionPooler: { user: `postgres.${PRODUCTION_REF}` },
  wrongBranch: { branch: "main" }, wrongLink: { linkedRef: PRODUCTION_REF },
  arbitraryHost: { host: "localhost" }, suffixAttack: { host: `db.${DEV_REF}.supabase.co.evil.invalid` },
  poolerSuffixAttack: { host: "aws.pooler.supabase.com.evil.invalid" }, customerRole: { user: "authenticated" },
  transactionPooler: { port: "6543" }, wrongDatabase: { database: "other" }, missingOwner: { ownerUserId: undefined },
  injectedOwner: { ownerUserId: "';commit;--" },
})) test(`rejects ${label} before opening a DB connection`, () => assert.throws(() => validateDevContext({ ...context, ...patch })));
test("preview rolls back; applying commits; no Auth/verification/guest mutations", () => {
  const preview = buildSeedSQL(context.ownerUserId);
  const apply = buildSeedSQL(context.ownerUserId, { apply: true });
  assert.match(preview, /rollback;$/);
  assert.match(apply, /commit;$/);
  assert.doesNotMatch(apply, /(?:insert into|update|delete from) (?:auth\.|public\.(?:guest_|player_|game_results))/i);
  assert.doesNotMatch(apply, /set_config|request\.jwt|disable.*trigger|disable.*row level/i);
  assert.throws(() => buildSeedSQL("';drop schema public;--"));
});
