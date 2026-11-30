#!/usr/bin/env php
<?php
/**
 * jmotion-sync.php: sync Jayco Data API datasets into J-Motion's Supabase.
 *
 *   php scripts/jmotion-sync.php [--dry-run] [products|despatch|employees ...]
 *
 *   products   all, is_current = (Current_YN = 'Y')  -> rpc sync_products
 *   despatch   offline_from = 6 months ago, no upper -> rpc sync_chassis_partial
 *   employees  ukg_employees, status = Active        -> rpc sync_operators
 *
 * The Postgres functions do all the merging; this script fetches, maps and
 * posts the whole array. One sync_runs row per dataset per run (not on a dry run).
 * All three functions take dry_run. sync_operators sets full_name only when it
 * creates an operator; it never renames an existing one.
 *
 * Secrets: JAYCO_DATA_TOKEN from ~/secrets/j-motion.env; Supabase URL and
 * service key from .env.local. None of them is ever printed or logged.
 */
declare(strict_types=1);

ini_set('zend.exception_ignore_args', '1');   // a stack trace must never show the token

const API_BASE      = 'https://data.jayco.com.au/v1';
const PAGE_SIZE     = 500;
const MIN_GAP_SEC   = 2.1;   // ~28 calls a minute, under the token's 30
const MAX_WAIT_SEC  = 300;   // longest Retry-After we will honour
const MAX_PAGES     = 200;   // 100,000 rows: a guard against a paging loop

date_default_timezone_set('Australia/Melbourne');

final class StopRun extends RuntimeException {}      // stop everything
final class DatasetFailed extends RuntimeException {} // this dataset failed

/* ---------------------------------------------------------------- output */

$SECRETS = [];   // values to scrub from anything we print

function say(string $msg): void
{
    fwrite(STDOUT, scrub($msg) . "\n");
}

function warn(string $msg): void
{
    fwrite(STDERR, scrub($msg) . "\n");
}

function scrub(string $s): string
{
    global $SECRETS;
    foreach ($SECRETS as $secret) {
        if ($secret !== '') $s = str_replace($secret, '[hidden]', $s);
    }
    return preg_replace('/jdk_[A-Za-z0-9_.\-]+/', '[hidden]', $s) ?? '';
}

/* --------------------------------------------------------------- secrets */

function read_env_file(string $path): array
{
    if (!is_readable($path)) throw new StopRun("Can't read $path.");
    $out = [];
    foreach (file($path, FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        $line = trim($line);
        if ($line === '' || $line[0] === '#') continue;
        if (str_starts_with($line, 'export ')) $line = substr($line, 7);
        $eq = strpos($line, '=');
        if ($eq === false) continue;
        $k = trim(substr($line, 0, $eq));
        $v = trim(substr($line, $eq + 1));
        if (strlen($v) >= 2 && ($v[0] === '"' || $v[0] === "'") && $v[-1] === $v[0]) $v = substr($v, 1, -1);
        $out[$k] = $v;
    }
    return $out;
}

/* ------------------------------------------------------------------ HTTP */

function http(string $method, string $url, array $headers, ?string $body = null, int $timeout = 60): array
{
    $respHeaders = [];
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER     => $headers,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_CONNECTTIMEOUT => 15,
        CURLOPT_FOLLOWLOCATION => false,   // never carry a token to another host
        CURLOPT_VERBOSE        => false,
        CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$respHeaders) {
            $p = strpos($line, ':');
            if ($p !== false) $respHeaders[strtolower(trim(substr($line, 0, $p)))] = trim(substr($line, $p + 1));
            return strlen($line);
        },
    ]);
    if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    $resBody = curl_exec($ch);
    $code    = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $err     = curl_error($ch);
    if ($resBody === false) return ['code' => 0, 'body' => '', 'headers' => [], 'neterr' => $err];
    return ['code' => $code, 'body' => (string)$resBody, 'headers' => $respHeaders, 'neterr' => ''];
}

/* ------------------------------------------------------------ Jayco API */

$API_CALLS = 0;

function api_throttle(): void
{
    static $last = 0.0;
    $gap = microtime(true) - $last;
    if ($last > 0 && $gap < MIN_GAP_SEC) usleep((int)((MIN_GAP_SEC - $gap) * 1e6));
    $last = microtime(true);
}

/** One GET against the API with the error rules applied. Returns the decoded body. */
function api_get(string $dataset, array $query, string $token): array
{
    global $API_CALLS;
    $url = API_BASE . '/' . $dataset . '?' . http_build_query($query);
    $headers = ['Authorization: Bearer ' . $token, 'Accept: application/json'];

    for ($attempt = 1; ; $attempt++) {
        api_throttle();
        $API_CALLS++;
        $r = http('GET', $url, $headers);

        if ($r['code'] === 0) {
            throw new DatasetFailed("Couldn't reach the Jayco Data API: {$r['neterr']}");
        }
        $doc  = json_decode($r['body'], true);
        $err  = is_array($doc) && isset($doc['error']) && is_array($doc['error']) ? $doc['error'] : [];
        $ecode = (string)($err['code'] ?? '');
        $emsg  = (string)($err['message'] ?? '');
        $rid   = isset($err['request_id']) ? " (request {$err['request_id']})" : '';

        if ($r['code'] === 200) {
            if (!is_array($doc) || !isset($doc['data']) || !is_array($doc['data']) || !isset($doc['page']) || !is_array($doc['page'])) {
                throw new DatasetFailed("The API answered 200 but not in the expected {data, page} shape.");
            }
            return $doc;
        }

        if ($r['code'] === 429 && ($ecode === 'source_busy' || $ecode === 'rate_limited')) {
            if ($attempt > 1) throw new DatasetFailed("The API is still busy after one retry ($ecode)$rid.");
            $wait = retry_seconds($r['headers'], $err);
            say("  The API says $ecode; waiting {$wait}s, then trying once more.");
            sleep($wait);
            continue;
        }
        if ($r['code'] === 429 && $ecode === 'day_quota') {
            throw new StopRun("The token's daily quota is used up (day_quota)$rid. Stopping; try again tomorrow.");
        }
        if ($r['code'] === 504 || $ecode === 'query_timeout') {
            throw new StopRun("The API timed out on $dataset ({$r['code']} $ecode)$rid. The filter needs narrowing.");
        }
        if ($r['code'] === 503) {
            throw new StopRun("The API is unavailable (503 $ecode)$rid. Stopping without retrying.");
        }
        if ($r['code'] === 400 && $ecode === 'filter_required') {
            $which = filter_named($err);
            throw new StopRun("The API wants a filter on $dataset: " . ($which !== '' ? $which : $emsg) . "$rid.");
        }
        if ($r['code'] === 403 && $ecode === 'missing_scope') {
            throw new StopRun("The token lacks a scope for $dataset: $emsg$rid. A new data request is needed.");
        }
        if ($r['code'] === 401) {
            throw new StopRun("The API rejected the token (401 $ecode)$rid: missing, revoked or expired.");
        }
        throw new DatasetFailed("The API answered {$r['code']}" . ($ecode !== '' ? " $ecode" : '') . ($emsg !== '' ? ": $emsg" : '') . $rid);
    }
}

function retry_seconds(array $headers, array $err): int
{
    foreach ([$headers['retry-after'] ?? null, $err['retry_after'] ?? null, $err['retry_after_seconds'] ?? null] as $v) {
        if ($v !== null && is_numeric($v)) return max(1, min(MAX_WAIT_SEC, (int)ceil((float)$v)));
    }
    return 60;
}

function filter_named(array $err): string
{
    foreach (['filter', 'filters', 'required', 'required_filters'] as $k) {
        if (isset($err[$k])) return is_array($err[$k]) ? implode(', ', $err[$k]) : (string)$err[$k];
    }
    return '';
}

/** Every page of a dataset for the given filters, or an exception. Never partial. */
function api_fetch_all(string $dataset, array $filters, array $fields, string $token): array
{
    $rows = [];
    $total = null;
    for ($page = 0, $offset = 0; ; $page++, $offset += PAGE_SIZE) {
        if ($page >= MAX_PAGES) throw new DatasetFailed("Stopped after " . MAX_PAGES . " pages; something is wrong with paging.");
        $doc = api_get($dataset, $filters + ['fields' => implode(',', $fields), 'limit' => PAGE_SIZE, 'offset' => $offset], $token);
        $got = count($doc['data']);
        $total ??= isset($doc['page']['total']) ? (int)$doc['page']['total'] : null;
        array_push($rows, ...$doc['data']);
        say("  page " . ($page + 1) . ": $got rows" . ($total !== null ? " (" . count($rows) . " of $total)" : ''));
        if (empty($doc['page']['has_more']) || $got === 0) break;
    }
    if ($total !== null && count($rows) !== $total) {
        throw new DatasetFailed("Fetched " . count($rows) . " rows but the API reported $total; the data changed while paging. Not merging a partial set.");
    }
    return $rows;
}

/* ------------------------------------------------------------- mapping */

function blank($v): bool
{
    return $v === null || (is_string($v) && trim($v) === '');
}

function str_or_null($v): ?string
{
    if (blank($v)) return null;
    return is_string($v) ? trim($v) : (string)$v;
}

function int_or_null($v): ?int
{
    if (blank($v)) return null;
    return is_numeric($v) ? (int)$v : null;
}

function ymd($v): ?string
{
    if (blank($v)) return null;
    return preg_match('/^(\d{4}-\d{2}-\d{2})/', (string)$v, $m) ? $m[1] : null;
}

/** CHRISTOPHER COPELAND -> Christopher Copeland; O'BRIEN -> O'Brien; SMITH-JONES -> Smith-Jones. */
function title_case(string $s): string
{
    $s = mb_strtolower(trim(preg_replace('/\s+/u', ' ', $s) ?? ''), 'UTF-8');
    return preg_replace_callback('/(^|[\s\-\'’])(\p{L})/u', fn($m) => $m[1] . mb_strtoupper($m[2], 'UTF-8'), $s) ?? $s;
}

$DATASETS = [
    'products' => [
        'api'     => 'products',
        // ALL products: Current_YN = N (or empty) does not mean out of production.
        // sync_products updates every product J-Motion has, inserts only current ones, retires none.
        'filters' => [],
        'fields'  => ['Layout_ID', 'Product_Code', 'Model', 'Product_Type', 'Product_Series', 'Year', 'ProductionFacility', 'Current_YN'],
        'key'     => 'product_code',
        'rpc'     => 'sync_products',
        'dry_run' => true,
        'map'     => fn(array $r) => [
            'product_code'       => str_or_null($r['Product_Code'] ?? null),
            'model'              => str_or_null($r['Model'] ?? null),
            'product_type'       => str_or_null($r['Product_Type'] ?? null),
            'product_series'     => str_or_null($r['Product_Series'] ?? null),
            'year'               => int_or_null($r['Year'] ?? null),
            'productionfacility' => str_or_null($r['ProductionFacility'] ?? null),
            'is_current'         => ($r['Current_YN'] ?? null) === 'Y',
            'source_id'          => str_or_null($r['Layout_ID'] ?? null),
        ],
    ],
    'despatch' => [
        'api'     => 'despatch',
        'filters' => fn() => ['offline_from' => date('Y-m-d', strtotime('-6 months'))],
        'fields'  => ['fk_Order_ID', 'Chassis', 'Model', 'Dealer', 'Run_No', 'statusNumber', 'dateOnLine', 'dateOffLine'],
        'key'     => 'chassisnumber',
        'rpc'     => 'sync_chassis_partial',
        'dry_run' => true,
        'map'     => fn(array $r) => [
            'chassisnumber'  => str_or_null($r['Chassis'] ?? null),
            'fk_order_id'    => str_or_null($r['fk_Order_ID'] ?? null),
            'model'          => str_or_null($r['Model'] ?? null),
            'dealer'         => str_or_null($r['Dealer'] ?? null),
            'runnumber'      => str_or_null($r['Run_No'] ?? null),
            'despatchstatus' => str_or_null($r['statusNumber'] ?? null),
            'dateonline'     => ymd($r['dateOnLine'] ?? null),
            'dateoffline'    => ymd($r['dateOffLine'] ?? null),
            'source_id'      => str_or_null($r['fk_Order_ID'] ?? null),
        ],
    ],
    'employees' => [
        'api'     => 'ukg_employees',
        'filters' => ['status' => 'Active'],
        'fields'  => ['Account_Id', 'Employee_Id', 'First_Name', 'Last_Name', 'Employee_Status'],
        'key'     => 'employee_id',
        'rpc'     => 'sync_operators',
        'dry_run' => true,
        // No team or production line: UKG has neither, and J-Motion's own values must stand.
        'map'     => fn(array $r) => [
            'employee_id' => str_or_null($r['Employee_Id'] ?? null),
            'full_name'   => title_case(trim(($r['First_Name'] ?? '') . ' ' . ($r['Last_Name'] ?? ''))),
            'is_active'   => ($r['Employee_Status'] ?? null) === 'Active',
            'source_id'   => str_or_null($r['Account_Id'] ?? null),
        ],
    ],
];

/* ------------------------------------------------------------ Supabase */

function sb_headers(array $sb, array $extra = []): array
{
    return array_merge([
        'apikey: ' . $sb['key'],
        'Authorization: Bearer ' . $sb['key'],
        'Content-Type: application/json',
        'Accept: application/json',
    ], $extra);
}

function sb_rpc(array $sb, string $fn, array $args): mixed
{
    $body = json_encode($args, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    $r = http('POST', $sb['url'] . '/rest/v1/rpc/' . $fn, sb_headers($sb), $body, 300);
    if ($r['code'] === 0) throw new DatasetFailed("Couldn't reach Supabase: {$r['neterr']}");
    $doc = json_decode($r['body'], true);
    // The merge functions end a dry run by raising an exception so the
    // transaction rolls back: message "DRY RUN", counts as JSON in details
    // (or after "DRY RUN " in the message). That is the success answer to a dry run.
    $dmsg = is_array($doc) ? trim((string)($doc['message'] ?? '')) : '';
    if ($r['code'] === 400 && ($args['dry_run'] ?? false) === true
        && ($dmsg === 'DRY RUN' || str_starts_with($dmsg, 'DRY RUN '))) {
        $json = $dmsg === 'DRY RUN' ? (string)($doc['details'] ?? '') : substr($dmsg, strlen('DRY RUN '));
        $counts = json_decode($json, true);
        if (!is_array($counts)) throw new DatasetFailed("$fn answered DRY RUN but its counts weren't readable JSON: $json");
        return $counts;
    }
    if ($r['code'] < 200 || $r['code'] >= 300) {
        $msg = is_array($doc) ? trim(($doc['message'] ?? '') . ' ' . ($doc['details'] ?? '') . ' ' . ($doc['hint'] ?? '')) : substr($r['body'], 0, 300);
        throw new DatasetFailed("$fn failed ({$r['code']}): $msg");
    }
    return $doc;
}

/** Pull updated / inserted / deactivated out of whatever the function returns. */
function counts_from($result): array
{
    if (is_array($result) && array_is_list($result) && isset($result[0]) && is_array($result[0])) $result = $result[0];
    $c = ['updated' => null, 'inserted' => null, 'deactivated' => null];
    if (is_array($result)) {
        foreach ($c as $k => $_) if (isset($result[$k]) && is_numeric($result[$k])) $c[$k] = (int)$result[$k];
    }
    return $c;
}

function sb_log_run(array $sb, array $row): void
{
    $r = http('POST', $sb['url'] . '/rest/v1/sync_runs', sb_headers($sb, ['Prefer: return=minimal']),
        json_encode($row, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
    if ($r['code'] < 200 || $r['code'] >= 300) {
        $doc = json_decode($r['body'], true);
        warn("  Couldn't write the sync_runs row ({$r['code']}): " . (is_array($doc) ? ($doc['message'] ?? '') : substr($r['body'], 0, 200)));
        $GLOBALS['LOG_FAILED'] = true;
    }
}

/* --------------------------------------------------------------- a run */

function run_dataset(string $name, array $ds, string $token, array $sb, bool $dry): string
{
    $started = date('c');
    $log = ['dataset' => $name, 'started_at' => $started, 'rows_in' => null,
            'updated' => null, 'inserted' => null, 'deactivated' => null];
    $finish = function (string $status, string $message) use (&$log, $sb, $dry, $name): string {
        $log['finished_at'] = date('c');
        $log['status'] = $status;
        $log['message'] = scrub($message);
        if (!$dry) sb_log_run($sb, $log);
        say("  $name: $status. $message");
        return $status;
    };

    $filters = is_callable($ds['filters']) ? ($ds['filters'])() : $ds['filters'];
    $desc = implode(', ', array_map(fn($k, $v) => "$k=$v", array_keys($filters), $filters));
    say("");
    say("== $name: fetching {$ds['api']}" . ($desc !== '' ? " where $desc" : ', all rows'));

    try {
        $raw = api_fetch_all($ds['api'], $filters, $ds['fields'], $token);
        $log['rows_in'] = count($raw);

        $payload = [];
        $skipped = 0;
        foreach ($raw as $r) {
            $m = ($ds['map'])($r);
            if (blank($m[$ds['key']])) { $skipped++; continue; }
            $payload[] = $m;
        }
        $keys = array_count_values(array_map(fn($m) => (string)$m[$ds['key']], $payload));
        $dupes = count(array_filter($keys, fn($n) => $n > 1));
        say("  mapped " . count($payload) . " rows" . ($skipped ? ", skipped $skipped with a blank {$ds['key']}" : '')
            . ($dupes ? "; note: $dupes {$ds['key']} values appear more than once" : ''));

        if (count($payload) === 0) {
            return $finish('refused', "Nothing to send: refusing to call {$ds['rpc']} with an empty array.");
        }

        $args = ['payload' => $payload];
        if ($ds['dry_run']) $args['dry_run'] = $dry;
        say("  calling {$ds['rpc']}" . ($dry ? ' as a dry run' : '') . " with " . count($payload) . " rows");
        $result = sb_rpc($sb, $ds['rpc'], $args);

        $c = counts_from($result);
        $log = array_merge($log, $c);
        $summary = "rows_in {$log['rows_in']}, sent " . count($payload)
            . ($skipped ? ", skipped $skipped" : '')
            . ", updated " . ($c['updated'] ?? '?') . ", inserted " . ($c['inserted'] ?? '?')
            . ", deactivated " . ($c['deactivated'] ?? '?');
        if (is_array($result) && !array_is_list($result)) {
            foreach ($result as $k => $v) {
                if (!in_array($k, ['rows_in', 'updated', 'inserted', 'deactivated'], true) && is_scalar($v)) $summary .= ", $k " . var_export($v, true);
            }
            if (isset($result['rows_in']) && (int)$result['rows_in'] !== count($payload)) {
                $summary .= " (note: the function counted rows_in {$result['rows_in']}, we sent " . count($payload) . ")";
            }
        }
        if (in_array(null, $c, true)) {
            $summary .= '. Function returned: ' . substr(json_encode($result, JSON_UNESCAPED_UNICODE) ?: '', 0, 300);
        }
        return $finish('ok', ($dry ? 'Dry run, nothing written. ' : '') . $summary);
    } catch (StopRun $e) {
        $finish('failed', $e->getMessage());
        throw $e;
    } catch (Throwable $e) {
        return $finish('failed', $e->getMessage());
    }
}

/* ---------------------------------------------------------------- main */

function usage(): never
{
    fwrite(STDERR, "Usage: php scripts/jmotion-sync.php [--dry-run] [products|despatch|employees ...]\n");
    exit(2);
}

$dry = false;
$want = [];
foreach (array_slice($argv, 1) as $a) {
    if ($a === '--dry-run') $dry = true;
    elseif ($a === '-h' || $a === '--help') usage();
    elseif (isset($DATASETS[$a])) $want[] = $a;
    else { fwrite(STDERR, "Unknown argument: $a\n"); usage(); }
}
$want = $want ? array_values(array_unique($want)) : array_keys($DATASETS);

$LOG_FAILED = false;
$exit = 0;
try {
    $home  = getenv('HOME') ?: (posix_getpwuid(posix_geteuid())['dir'] ?? '');
    $token = read_env_file($home . '/secrets/j-motion.env')['JAYCO_DATA_TOKEN'] ?? '';
    if (!str_starts_with($token, 'jdk_')) throw new StopRun("JAYCO_DATA_TOKEN is missing or malformed in ~/secrets/j-motion.env.");

    $env = read_env_file(dirname(__DIR__) . '/.env.local');
    $sb  = ['url' => rtrim($env['NEXT_PUBLIC_SUPABASE_URL'] ?? $env['SUPABASE_URL'] ?? '', '/'),
            'key' => $env['SUPABASE_SERVICE_ROLE_KEY'] ?? ''];
    if ($sb['url'] === '' || $sb['key'] === '') throw new StopRun("Supabase URL or service key missing from .env.local.");
    $SECRETS = [$token, $sb['key']];

    say("J-Motion sync " . date('Y-m-d H:i') . ($dry ? ' (dry run: no changes, no sync_runs rows)' : '') . ": " . implode(', ', $want));

    foreach ($want as $i => $name) {
        if ($dry && !$DATASETS[$name]['dry_run']) {
            say("");
            say("== $name: skipped on a dry run ({$DATASETS[$name]['rpc']} has no dry_run parameter)");
            continue;
        }
        try {
            if (run_dataset($name, $DATASETS[$name], $token, $sb, $dry) !== 'ok') $exit = 1;
        } catch (StopRun $e) {
            $exit = 1;
            $left = array_slice($want, $i + 1);
            if ($left) say("  Not running: " . implode(', ', $left) . '.');
            break;
        }
    }
} catch (StopRun $e) {
    warn($e->getMessage());
    $exit = 1;
} catch (Throwable $e) {
    warn('Unexpected error: ' . $e->getMessage());
    $exit = 1;
}

if ($LOG_FAILED) $exit = 1;
say("");
say("Done. $API_CALLS API calls." . ($exit ? ' Something did not succeed; see above.' : ''));
exit($exit);
