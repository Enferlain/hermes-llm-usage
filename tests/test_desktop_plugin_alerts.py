"""Expiry / rollover alert logic in desktop-plugins/llm-usage/plugin.js.

The alert core in plugin.js is deliberately free of SDK dependencies, so the
source can be loaded directly by Node with the import block stripped and the
`export default` registration object replaced by a CommonJS export. These
tests exercise evaluateAlerts() and its helpers the same way the ticker does.
"""

import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
PLUGIN = ROOT / "desktop-plugins" / "llm-usage" / "plugin.js"

# The only imported identifier evaluated at module scope is atom(); everything
# else from the SDK is referenced inside function bodies that we never call.
HARNESS_PREAMBLE = """
const atom = (initial) => {
  const box = { _v: initial }
  return { get: () => box._v, set: (v) => { box._v = v } }
}
"""

HARNESS_EXPORTS = "module.exports = { evaluateAlerts, parseLeadsList, normalizeAlerts, alertWindowClass }"


def load_module_js() -> str:
    source = PLUGIN.read_text(encoding="utf-8")
    # Drop the three import statements (the multi-line SDK import first).
    source = re.sub(r"import\s*\{[\s\S]*?\}\s*from\s*'[^']*'", "", source, count=1)
    source = re.sub(r"^import[^\n]*\n", "", source, flags=re.M)
    source = re.sub(r"export\s+default\s*\{[\s\S]*$", HARNESS_EXPORTS + "\n", source)
    return HARNESS_PREAMBLE + source


def run_node(script: str) -> dict:
    """Evaluate a JS snippet that requires the stripped plugin; return JSON."""
    with tempfile.TemporaryDirectory(prefix="llm-usage-alerts-") as tmp:
        module_path = Path(tmp) / "module.js"
        script_path = Path(tmp) / "run.js"
        module_path.write_text(load_module_js(), encoding="utf-8")
        body = (
            "const m = require(" + repr(str(module_path)) + ");\n"
            "const { evaluateAlerts, parseLeadsList, normalizeAlerts, alertWindowClass } = m;\n"
            "const log = [];\n"
            + script
            + "\nconsole.log(JSON.stringify(log));\n"
        )
        script_path.write_text(body, encoding="utf-8")
        result = subprocess.run(
            ["node", str(script_path)], capture_output=True, text=True, check=True, cwd=ROOT
        )
        lines = [line for line in result.stdout.splitlines() if line.strip()]
        return __import__("json").loads(lines[-1])


class ParseLeadsListTests(unittest.TestCase):
    def test_parses_comma_and_space_separated_numbers(self):
        out = run_node("log.push(parseLeadsList('10, 5', 3600))")
        self.assertEqual(out[0], [36000, 18000])

    def test_rejects_non_numeric_tokens(self):
        out = run_node("log.push(parseLeadsList('10, abc', 3600))")
        self.assertIsNone(out[0])

    def test_empty_string_means_empty_list(self):
        out = run_node("log.push(parseLeadsList('', 60))")
        self.assertEqual(out[0], [])


class EvaluateAlertsTests(unittest.TestCase):
    """Each case drives evaluateAlerts through the same call shape as the ticker."""

    def run_case(self, script):
        return run_node(script)

    def test_weekly_first_stage_fires_ten_hours_out(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'codex', name: 'Codex', windows: ["
            "  { id: 'weekly', label: 'Weekly Codex', used_pct: 20, resets_at: now + 9 * 3600 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ fires: r.fires, seen: r.seenNext });"
        )
        r = out[0]
        self.assertEqual(len(r["fires"]), 1)
        self.assertEqual(r["fires"][0]["kind"], "expiry")
        self.assertIn("resets in 9h", r["fires"][0]["message"])
        self.assertIn("80% unused", r["fires"][0]["message"])
        self.assertEqual(r["seen"]["codex:weekly"]["resets_at"], 1800000000 + 9 * 3600)

    def test_weekly_second_stage_fires_five_hours_out(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'codex', name: 'Codex', windows: ["
            "  { id: 'weekly', label: 'Weekly Codex', used_pct: 20, resets_at: now + 4 * 3600 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length, kind: r.fires[0] && r.fires[0].kind, msg: r.fires[0] && r.fires[0].message });"
        )
        r = out[0]
        self.assertEqual(r["n"], 1)
        self.assertIn("resets in 4h", r["msg"])

    def test_no_expiry_warning_above_usage_cap(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'codex', name: 'Codex', windows: ["
            "  { id: 'weekly', label: 'Weekly Codex', used_pct: 60, resets_at: now + 4 * 3600 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length });"
        )
        self.assertEqual(out[0]["n"], 0)

    def test_five_hour_class_uses_minute_leads(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'zai', name: 'Z.ai', windows: ["
            "  { id: 'five_hour', label: '5-hour tokens', used_pct: 10, resets_at: now + 50 * 60 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length, msg: r.fires[0] && r.fires[0].message });"
        )
        r = out[0]
        self.assertEqual(r["n"], 1)
        self.assertIn("resets in 50m", r["msg"])

    def test_notification_fires_once_per_window_instance(self):
        script = (
            "const now = 1800000000;"
            "const settings = { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            " leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] };"
            "const providers = [{ id: 'zai', name: 'Z.ai', windows: ["
            " { id: 'five_hour', label: '5-hour tokens', used_pct: 10, resets_at: now + 50 * 60 }"
            "]}];"
            "const a = evaluateAlerts({ providers, settings, seen: {}, fired: {}, now });"
            "const b = evaluateAlerts({ providers, settings, seen: a.seenNext, fired: a.firedNext, now });"
            "log.push({ a: a.fires.length, b: b.fires.length });"
        )
        out = self.run_case(script)
        self.assertEqual(out[0]["a"], 1)
        self.assertEqual(out[0]["b"], 0)

    def test_rollover_when_snapshot_shows_past_reset(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'zai', name: 'Z.ai', windows: ["
            "  { id: 'five_hour', label: '5-hour tokens', used_pct: 12, resets_at: now - 120 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length, kind: r.fires[0] && r.fires[0].kind, msg: r.fires[0] && r.fires[0].message });"
        )
        r = out[0]
        self.assertEqual(r["n"], 1)
        self.assertEqual(r["kind"], "rollover")
        self.assertIn("rolled over", r["msg"])
        self.assertIn("ended 12% used", r["msg"])

    def test_rollover_when_window_replaced_between_ticks(self):
        script = (
            "const now = 1800000000;"
            "const oldAt = now - 600;"
            "const settings = { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            " leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] };"
            "const seen = { 'zai:five_hour': { resets_at: oldAt, used_pct: 30, label: '5-hour' } };"
            "const providers = [{ id: 'zai', name: 'Z.ai', windows: ["
            " { id: 'five_hour', label: '5-hour tokens', used_pct: 0, resets_at: now + 4 * 3600 }"
            "]}];"
            "const r = evaluateAlerts({ providers, settings, seen, fired: {}, now });"
            "log.push({ fires: r.fires.map(f => [f.kind, f.message]) });"
        )
        out = self.run_case(script)
        kinds = [f[0] for f in out[0]["fires"]]
        # The replaced instance reports its rollover; the fresh instance is far
        # from its 60-minute lead, so nothing else fires.
        self.assertIn("rollover", kinds)
        self.assertEqual(kinds.count("rollover"), 1)
        self.assertEqual(kinds.count("expiry"), 0)
        msg = [f[1] for f in out[0]["fires"] if f[0] == "rollover"][0]
        self.assertIn("ended 30% used", msg)

    def test_muted_provider_is_silent_and_untracked(self):
        script = (
            "const now = 1800000000;"
            "const settings = { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            " leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: ['antigravity'] };"
            "const seen = { 'antigravity:gemini_five_hour': { resets_at: now - 600, used_pct: 30, label: '5-hour Gemini' } };"
            "const providers = [{ id: 'antigravity', name: 'Antigravity', windows: ["
            " { id: 'gemini_five_hour', label: 'Five Hour Gemini', used_pct: 0, resets_at: now + 3600 }"
            "]}];"
            "const r = evaluateAlerts({ providers, settings, seen, fired: {}, now });"
            "log.push({ n: r.fires.length, seen: Object.keys(r.seenNext) });"
        )
        out = self.run_case(script)
        self.assertEqual(out[0]["n"], 0)
        self.assertEqual(out[0]["seen"], [])

    def test_disabled_settings_suppress_everything(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'zai', name: 'Z.ai', windows: ["
            "  { id: 'five_hour', label: '5-hour tokens', used_pct: 10, resets_at: now + 50 * 60 }"
            " ]}],"
            " settings: { enabled: false, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length, tracked: Object.keys(r.seenNext).length });"
        )
        # Tracking continues (so re-enabling has fresh state), nothing notifies.
        self.assertEqual(out[0]["n"], 0)
        self.assertEqual(out[0]["tracked"], 1)

    def test_fired_entries_prune_after_48_hours(self):
        script = (
            "const now = 1800000000;"
            "const settings = { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            " leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] };"
            "const fired = {};"
            "fired['zai:five_hour:' + (now - 50 * 3600) + ':rollover'] = now - 50 * 3600;"
            "fired['zai:five_hour:' + (now - 10 * 3600) + ':rollover'] = now - 10 * 3600;"
            "const providers = [{ id: 'zai', name: 'Z.ai', windows: ["
            " { id: 'five_hour', label: '5-hour tokens', used_pct: 0, resets_at: now + 4 * 3600 }"
            "]}];"
            "const r = evaluateAlerts({ providers, settings, seen: {}, fired, now });"
            "log.push({ keys: Object.keys(r.firedNext) });"
        )
        out = self.run_case(script)
        keys = out[0]["keys"]
        self.assertEqual(len(keys), 1)
        self.assertIn("rollover", keys[0])
        self.assertNotIn(str(int(1800000000 - 50 * 3600)), keys[0])

    def test_empty_lead_list_disables_that_class(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'codex', name: 'Codex', windows: ["
            "  { id: 'weekly', label: 'Weekly Codex', used_pct: 10, resets_at: now + 4 * 3600 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length });"
        )
        self.assertEqual(out[0]["n"], 0)

    def test_rollover_switch_off_keeps_expiry(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'zai', name: 'Z.ai', windows: ["
            "  { id: 'five_hour', label: '5-hour tokens', used_pct: 10, resets_at: now + 50 * 60 },"
            "  { id: 'mcp_monthly', label: 'MCP monthly', used_pct: 0, resets_at: now - 60 }"
            " ]}],"
            " settings: { enabled: true, rollover: false, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ kinds: r.fires.map(f => f.kind) });"
        )
        self.assertEqual(out[0]["kinds"], ["expiry"])

    def test_normalize_alerts_fills_defaults_for_partial_stored_state(self):
        out = self.run_case(
            "log.push(normalizeAlerts({ enabled: false }));"
        )
        r = out[0]
        self.assertFalse(r["enabled"])
        self.assertEqual(r["leadsFiveHourMin"], [60])
        self.assertEqual(r["leadsWeeklyHours"], [10, 5])
        self.assertEqual(r["usageCapPct"], 50)
        self.assertTrue(r["rollover"])

    def test_unknown_window_type_falls_back_to_five_hour_leads(self):
        out = self.run_case(
            "const now = 1800000000;"
            "const r = evaluateAlerts({"
            " providers: [{ id: 'nous', name: 'Nous', windows: ["
            "  { id: 'monthly', label: 'Monthly plan', used_pct: 5, resets_at: now + 40 * 60 }"
            " ]}],"
            " settings: { enabled: true, rollover: true, leadsFiveHourMin: [60],"
            "  leadsWeeklyHours: [10, 5], usageCapPct: 50, mutedProviders: [] },"
            " seen: {}, fired: {}, now });"
            "log.push({ n: r.fires.length, msg: r.fires[0] && r.fires[0].message });"
        )
        r = out[0]
        self.assertEqual(r["n"], 1)
        self.assertIn("resets in 40m", r["msg"])


if __name__ == "__main__":
    unittest.main()
