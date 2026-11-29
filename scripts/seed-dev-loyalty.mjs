// Developer-only DEV bootstrap. Never imported by the application or an API.
// Supply PostgreSQL admin credentials through PG* environment variables only.
// node scripts/seed-dev-loyalty.mjs --dry-run --owner-user-id <verified UUID>
// node scripts/seed-dev-loyalty.mjs --apply --owner-user-id <verified UUID>
// Re-running preserves IDs/tokens/balances; divergent existing settings abort.
// Cleanup: deactivate this TEST venue through an authorized platform operation.
// Do not delete immutable loyalty audit history after acceptance transactions.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const DEV_REF = "hnepinhcquflinyxxdnj";
export const PRODUCTION_REF = "zuuvqxcksbcnllumxprr";
export const TEST_SLUG = "test_sadakat_dev";
const TEST_NAME = "TEST - Sadakat Kabul (DEV)";
const SOURCE_SLUG = "arada_cadde54";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function validateDevContext(context) {
  const { branch, linkedRef, host, user, port, database, ownerUserId } = context;
  if (branch !== "founder-v2" || linkedRef !== DEV_REF) throw Error("SEED_DEV_CONTEXT_REQUIRED");
  if (String(host).includes(PRODUCTION_REF) || String(user).includes(PRODUCTION_REF)) {
    throw Error("SEED_PRODUCTION_FORBIDDEN");
  }
  const direct = host === `db.${DEV_REF}.supabase.co` && ["postgres", "cli_login_postgres"].includes(user);
  const pooler = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host ?? "")
    && ["postgres", "cli_login_postgres"].some((role) => user === `${role}.${DEV_REF}`);
  if ((!direct && !pooler) || String(port) !== "5432" || database !== "postgres") {
    throw Error("SEED_DEV_ADMIN_CONNECTION_REQUIRED");
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerUserId ?? "")) {
    throw Error("SEED_VERIFIED_OWNER_UUID_REQUIRED");
  }
}

export function buildSeedSQL(ownerUserId, { apply = false } = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(ownerUserId ?? "")) throw Error("SEED_INVALID_OWNER");
  return `begin read write;
set local role postgres;
set local search_path = '';
set local lock_timeout = '5s';
set local statement_timeout = '30s';
select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('arada-dev-seed:${TEST_SLUG}', 0));
do $seed$
declare
  source_venue public.venues;
  target public.venues;
  owner_id uuid := '${ownerUserId}';
  owner_role text;
begin
  if current_user <> 'postgres' then raise exception 'SEED_ADMIN_REQUIRED'; end if;
  -- Identity comes from BOTH the existing Auth record and verified membership.
  -- No Auth users are created, updated, confirmed, or impersonated by this seed.
  perform 1 from auth.users u where u.id=owner_id and u.email_confirmed_at is not null
    and u.deleted_at is null and (u.banned_until is null or u.banned_until < now()) for share;
  if not found then raise exception 'SEED_VERIFIED_OWNER_REQUIRED'; end if;
  select * into source_venue from public.venues where slug='${SOURCE_SLUG}' and is_active for share;
  if not found then raise exception 'SEED_SOURCE_VENUE_REQUIRED'; end if;
  perform 1 from public.venue_members where venue_id=source_venue.id and user_id=owner_id and role='owner' for share;
  if not found then raise exception 'SEED_SOURCE_OWNER_MEMBERSHIP_REQUIRED'; end if;
  -- This TEST venue is colocated with the already-recorded real venue, not a
  -- fake device location. Existing server GPS/radius/accuracy checks still apply.
  if source_venue.latitude is null or source_venue.longitude is null then
    raise exception 'SEED_REAL_VENUE_LOCATION_REQUIRED';
  end if;
  if source_venue.verification_radius_m<>150 or source_venue.verification_max_accuracy_m<>150
     or source_venue.verification_ttl_minutes<>30 then raise exception 'SEED_LOCATION_POLICY_CHANGED'; end if;
  select * into target from public.venues where slug='${TEST_SLUG}' for update;
  if found then
    if target.name<>'${TEST_NAME}' or not target.is_active
       or target.latitude is distinct from source_venue.latitude
       or target.longitude is distinct from source_venue.longitude
       or target.verification_radius_m<>150 or target.verification_max_accuracy_m<>150
       or target.verification_ttl_minutes<>30 then raise exception 'SEED_TARGET_COLLISION'; end if;
  else
    insert into public.venues(name,slug,latitude,longitude,verification_radius_m,verification_max_accuracy_m,verification_ttl_minutes)
    values('${TEST_NAME}','${TEST_SLUG}',source_venue.latitude,source_venue.longitude,150,150,30)
    returning * into target;
  end if;
  if exists(select 1 from public.venue_members where venue_id=target.id and user_id<>owner_id) then
    raise exception 'SEED_TARGET_MEMBERSHIP_COLLISION';
  end if;
  select role into owner_role from public.venue_members where venue_id=target.id and user_id=owner_id for update;
  if found then
    if owner_role<>'owner' then raise exception 'SEED_TARGET_ROLE_COLLISION'; end if;
  else
    insert into public.venue_members(venue_id,user_id,role) values(target.id,owner_id,'owner');
  end if;
  -- Package is supplied by the existing new-venue trigger (games by default).
  -- Never upgrade an existing package, and never change another venue's rights.
  perform 1 from public.venue_module_settings where venue_id=target.id and package='games' for update;
  if not found then raise exception 'SEED_GAMES_ENTITLEMENT_REQUIRED'; end if;
  update public.venue_module_settings set loyalty_enabled=true where venue_id=target.id and not loyalty_enabled;
  insert into public.venue_loyalty_settings(venue_id,stamp_goal,reward_description,campaign_model)
  values(target.id,3,'1 ücretsiz test kahvesi','PER_ITEM') on conflict(venue_id) do nothing;
  perform 1 from public.venue_loyalty_settings where venue_id=target.id and stamp_goal=3
    and reward_description='1 ücretsiz test kahvesi' and campaign_model='PER_ITEM' for share;
  if not found then raise exception 'SEED_CAMPAIGN_COLLISION'; end if;
  insert into public.venue_tables(venue_id,name) values(target.id,'TEST Masa 1')
    on conflict(venue_id,name) do nothing;
  perform 1 from public.venue_tables where venue_id=target.id and name='TEST Masa 1' and is_active for share;
  if not found then raise exception 'SEED_TABLE_COLLISION'; end if;
end;
$seed$;
select json_build_object('devRef','${DEV_REF}','applied',${apply ? "true" : "false"},
 'venueId',v.id,'slug',v.slug,'name',v.name,'package',m.package,'loyaltyEnabled',m.loyalty_enabled,
 'stampGoal',s.stamp_goal,'campaignModel',s.campaign_model,'rewardDescription',s.reward_description,
 'tableName',t.name,'tableId',t.id,'publicToken',t.public_token,'locationSource','${SOURCE_SLUG}',
 'radiusM',v.verification_radius_m,'maxAccuracyM',v.verification_max_accuracy_m,'verificationTtlMinutes',v.verification_ttl_minutes)
 from public.venues v join public.venue_module_settings m on m.venue_id=v.id
 join public.venue_loyalty_settings s on s.venue_id=v.id join public.venue_tables t on t.venue_id=v.id
 where v.slug='${TEST_SLUG}' and t.name='TEST Masa 1';
${apply ? "commit" : "rollback"};`;
}

export function main(args = process.argv.slice(2)) {
  const mode = args[0], ownerUserId = args[2];
  if (!["--apply", "--dry-run"].includes(mode) || args[1] !== "--owner-user-id" || args.length !== 3) {
    throw Error("SEED_USAGE_APPLY_OR_DRY_RUN_AND_OWNER_USER_ID_REQUIRED");
  }
  const branch = spawnSync("git", ["branch", "--show-current"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  validateDevContext({ branch: branch.stdout?.trim(), linkedRef: fs.readFileSync(path.join(ROOT, "supabase/.temp/project-ref"), "utf8").trim(),
    host: process.env.PGHOST, user: process.env.PGUSER, port: process.env.PGPORT,
    database: process.env.PGDATABASE, ownerUserId });
  if (!process.env.PGPASSWORD) throw Error("SEED_ADMIN_CREDENTIAL_REQUIRED");
  // Whitelist connection variables: PGSERVICE/PGHOSTADDR/PGOPTIONS cannot
  // redirect the pinned target or inject connection/session options.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|SUPABASE|DATABASE_URL)/i.test(key)));
  for (const key of ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE"]) env[key] = process.env[key];
  Object.assign(env, { PGSSLMODE: "require", PGCONNECT_TIMEOUT: "15", PGCLIENTENCODING: "UTF8", PGAPPNAME: "arada_dev_loyalty_seed" });
  const psql = process.env.DEV_SEED_PSQL ?? (process.platform === "win32" ? "C:/Program Files/PostgreSQL/17/bin/psql.exe" : "psql");
  const result = spawnSync(psql, ["-X", "-q", "-A", "-t", "--no-password", "-v", "ON_ERROR_STOP=1"], {
    input: buildSeedSQL(ownerUserId, { apply: mode === "--apply" }), env, encoding: "utf8", windowsHide: true, timeout: 60000,
  });
  // Never echo raw SQL diagnostics, credentials, connection strings or auth data.
  if (result.status !== 0 || result.error) {
    const reason = result.stderr?.match(/\bSEED_[A-Z_]+\b/)?.[0] ?? "SEED_DATABASE_OPERATION_FAILED";
    throw Error(reason);
  }
  const receipt = result.stdout.split(/\r?\n/).find((line) => line.startsWith('{"devRef"') || line.startsWith('{"devRef" :'));
  if (!receipt) throw Error("SEED_RECEIPT_UNAVAILABLE_VERIFY_BEFORE_RETRY");
  return JSON.parse(receipt);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(main())); }
  catch (error) {
    console.error(/^SEED_[A-Z_]+$/.test(error.message) ? error.message : "SEED_OPERATION_FAILED");
    process.exitCode = 1;
  }
}
