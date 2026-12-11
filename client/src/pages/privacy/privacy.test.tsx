import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { App } from "@/App"
import { jsonResponse, renderWithProviders } from "@/test/renderWithProviders"
import { mockApi, personalWorkspace, testUser } from "@/test/apiRoutes"
import { PrivacyPolicyForm } from "@/features/privacy/PrivacyPolicyForm"
import type { PolicyLayer } from "@/features/privacy/api"

const admin = { ...testUser, role: "admin" as const }
const OPEN = { allowedProviders: [], allowedHosts: [], localOnly: false, retentionDays: null }

const PRIVACY = {
  workspace: OPEN,
  instance: { ...OPEN, allowedProviders: ["anthropic", "ollama"], retentionDays: 90 },
  effective: { localOnly: false, retentionDays: 90, allowedProviders: ["anthropic", "ollama"], allowedHosts: null },
  stale: { allowedProviders: [], allowedHosts: [], retentionDays: false },
}

// A workspace policy saved before the instance narrowed past every value of it.
const STALE = {
  workspace: { ...OPEN, allowedProviders: ["openai"], allowedHosts: ["a.internal"], retentionDays: 90 },
  instance: { ...OPEN, allowedProviders: ["anthropic"], allowedHosts: ["b.internal"], retentionDays: 30 },
  effective: { localOnly: false, retentionDays: 30, allowedProviders: [], allowedHosts: [] },
  stale: { allowedProviders: ["openai"], allowedHosts: ["a.internal"], retentionDays: true },
}

const ENTRY = {
  id: "a1",
  createdAt: new Date().toISOString(),
  workspaceId: "w-personal",
  workspaceName: "Ada Lovelace",
  repository: "github.com/acme/web",
  changeNumber: 7,
  jobId: "j1",
  purpose: "review",
  provider: "anthropic",
  host: "api.anthropic.com",
  model: "anthropic/claude-sonnet-4-5",
  inputTokens: 1200,
  cachedInputTokens: 0,
  outputTokens: 300,
  reasoningTokens: 0,
  latencyMs: 900,
  outcome: "ok",
  errorKind: null,
}

const AUDIT = { entries: [ENTRY], total: 1, page: 1, limit: 10 }

// Picks a provider from the dropdown, then closes it (the list is modal).
async function pickProvider(name: string) {
  await userEvent.click(await screen.findByRole("combobox", { name: "Allowed providers" }))
  await userEvent.click(screen.getByRole("option", { name }))
  await userEvent.keyboard("{Escape}")
}

function bodyOf(spy: ReturnType<typeof mockApi>, url: string, method: string) {
  const call = spy.mock.calls.find(([u, init]) => String(u) === url && init?.method === method)
  return JSON.parse(String(call?.[1]?.body))
}

describe("Privacy page", () => {
  it("shows the instance limits and saves a narrower workspace policy", async () => {
    const spy = mockApi({
      "GET /api/privacy": PRIVACY,
      "GET /api/privacy/audit-log": AUDIT,
      "PUT /api/privacy": () =>
        jsonResponse(200, { ...PRIVACY, workspace: { ...OPEN, allowedProviders: ["ollama"], localOnly: true, retentionDays: 30 } }),
    })
    renderWithProviders(<App />, { route: "/privacy" })

    expect(await screen.findByRole("heading", { name: "Privacy" })).toBeInTheDocument()
    expect(await screen.findByText(/Empty follows the instance \(90 days\)/)).toBeInTheDocument()

    await pickProvider("Ollama")
    await userEvent.click(screen.getByRole("switch", { name: "Local only" }))
    await userEvent.type(screen.getByLabelText("Review data retention (days)"), "30")
    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))

    expect(await screen.findByText("Privacy settings saved")).toBeInTheDocument()
    expect(bodyOf(spy, "/api/privacy", "PUT")).toEqual({
      allowedProviders: ["ollama"],
      allowedHosts: [],
      localOnly: true,
      retentionDays: 30,
    })
  })

  it("puts server field errors on their fields", async () => {
    mockApi({
      "GET /api/privacy": PRIVACY,
      "GET /api/privacy/audit-log": AUDIT,
      "PUT /api/privacy": () =>
        jsonResponse(400, { message: "Validation failed", errors: { retentionDays: ["Instance settings changed"] } }),
    })
    renderWithProviders(<App />, { route: "/privacy" })

    await userEvent.type(await screen.findByLabelText("Review data retention (days)"), "60")
    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))

    expect(await screen.findByText("Instance settings changed")).toBeInTheDocument()
  })

  it("refuses retention above the instance limit without a request", async () => {
    const spy = mockApi({ "GET /api/privacy": PRIVACY })
    renderWithProviders(<App />, { route: "/privacy" })

    await userEvent.type(await screen.findByLabelText("Review data retention (days)"), "120")
    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))

    expect(await screen.findByText("Must be at most 90 days (the instance limit)")).toBeInTheDocument()
    expect(spy.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false)
  })

  it("summarises the policy in effect", async () => {
    mockApi({ "GET /api/privacy": PRIVACY })
    renderWithProviders(<App />, { route: "/privacy" })

    const summary = await screen.findByLabelText("Policy in effect")
    expect(within(summary).getByText("Anthropic")).toBeInTheDocument()
    expect(within(summary).getByText("Ollama")).toBeInTheDocument()
    expect(within(summary).getByText("Any host")).toBeInTheDocument()
    expect(within(summary).getByText("90 days")).toBeInTheDocument()
    // Providers and retention both come from the instance here.
    expect(within(summary).getAllByText("Set by instance")).toHaveLength(2)
  })

  it("does not list providers or hosts a narrower instance has since blocked", async () => {
    mockApi({ "GET /api/privacy": STALE })
    renderWithProviders(<App />, { route: "/privacy" })

    const summary = await screen.findByLabelText("Policy in effect")
    expect(within(summary).queryByText("OpenAI")).not.toBeInTheDocument()
    expect(within(summary).queryByText("a.internal")).not.toBeInTheDocument()
    expect(within(summary).getByText(/No provider allowed/)).toBeInTheDocument()
    expect(within(summary).getByText(/No host allowed/)).toBeInTheDocument()
    expect(within(summary).getByText("30 days")).toBeInTheDocument()
    expect(within(summary).getAllByText("Set by instance")).toHaveLength(3)
  })

  it("flags saved values a narrower instance left without effect before any save", async () => {
    mockApi({ "GET /api/privacy": STALE })
    renderWithProviders(<App />, { route: "/privacy" })

    expect(await screen.findByText(/No longer allowed by the instance, so it has no\s+effect: OpenAI/)).toBeInTheDocument()
    expect(screen.getByText(/Not covered by the instance's hosts, so it has no effect: a.internal/)).toBeInTheDocument()
    expect(screen.getByText(/Longer than the instance limit \(30 days\)/)).toBeInTheDocument()

    // Narrowing the value clears its warning.
    const retention = screen.getByLabelText("Review data retention (days)")
    await userEvent.clear(retention)
    await userEvent.type(retention, "14")
    expect(screen.queryByText(/Longer than the instance limit/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Remove a.internal" }))
    expect(screen.queryByText(/Not covered by the instance's hosts/)).not.toBeInTheDocument()
  })

  it("disables providers the instance blocks", async () => {
    mockApi({ "GET /api/privacy": PRIVACY })
    renderWithProviders(<App />, { route: "/privacy" })

    await userEvent.click(await screen.findByRole("combobox", { name: "Allowed providers" }))
    const list = screen.getByRole("listbox")
    expect(within(list).getByRole("option", { name: /OpenAI/ })).toHaveAttribute("aria-disabled", "true")
    expect(within(list).getByRole("option", { name: "Anthropic" })).toHaveAttribute("aria-disabled", "false")
    expect(within(list).getAllByText("Blocked by instance")).toHaveLength(2)
  })

  it("flags hosts the instance does not cover and refuses them without a request", async () => {
    const instance = { ...OPEN, allowedHosts: ["*.internal"] }
    const spy = mockApi({
      "GET /api/privacy": { ...PRIVACY, instance, effective: { ...PRIVACY.effective, allowedProviders: null } },
      "PUT /api/privacy": () => jsonResponse(200, { ...PRIVACY, instance, workspace: { ...OPEN, allowedHosts: ["a.internal"] } }),
    })
    renderWithProviders(<App />, { route: "/privacy" })

    // Typed in capitals: the message names it as the server stores it.
    await userEvent.type(await screen.findByLabelText("Allowed hosts"), "a.internal{Enter}X.LAN{Enter}")
    expect(screen.getByText("X.LAN").closest("[data-slot=badge]")).toHaveAttribute("title", "Not allowed by instance")
    expect(screen.getByText("a.internal").closest("[data-slot=badge]")).not.toHaveAttribute("title")

    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))
    expect(await screen.findByText("Not allowed on this instance: x.lan")).toBeInTheDocument()
    expect(spy.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false)

    // Revalidating on an unrelated edit keeps the message while the host stays.
    await userEvent.type(screen.getByLabelText("Allowed hosts"), "b.internal{Enter}")
    expect(screen.getByText("Not allowed on this instance: x.lan")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Remove b.internal" }))

    // A covered host alone saves.
    await userEvent.click(screen.getByRole("button", { name: "Remove X.LAN" }))
    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))
    await waitFor(() => expect(spy.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true))
    expect(bodyOf(spy, "/api/privacy", "PUT").allowedHosts).toEqual(["a.internal"])
  })

  it("fills retention from presets and resets unsaved changes", async () => {
    mockApi({ "GET /api/privacy": PRIVACY })
    renderWithProviders(<App />, { route: "/privacy" })

    const retention = await screen.findByLabelText("Review data retention (days)")
    // Over the instance limit of 90 days.
    expect(screen.getByRole("button", { name: "365 days" })).toBeDisabled()
    await userEvent.click(screen.getByRole("button", { name: "30 days" }))
    expect(retention).toHaveValue("30")
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Instance limit" }))
    expect(retention).toHaveValue("")

    await pickProvider("Ollama")
    expect(screen.getByRole("combobox", { name: "Allowed providers" })).toHaveTextContent("Ollama")
    await userEvent.click(screen.getByRole("button", { name: "Reset" }))
    expect(screen.getByRole("combobox", { name: "Allowed providers" })).not.toHaveTextContent("Ollama")
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument()
  })

  it("lists the workspace's model requests in the audit log tab and exports them", async () => {
    const spy = mockApi({
      "GET /api/privacy": PRIVACY,
      "GET /api/privacy/audit-log": AUDIT,
      "GET /api/privacy/audit-log/export": () => new Response("time,workspace\r\n", { status: 200 }),
    })
    renderWithProviders(<App />, { route: "/privacy" })

    // The policy tab opens first; the log loads with its tab.
    expect(await screen.findByText("Workspace policy")).toBeInTheDocument()
    expect(screen.queryByText("anthropic/claude-sonnet-4-5")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("tab", { name: "Audit log" }))

    const row = (await screen.findByText("anthropic/claude-sonnet-4-5")).closest("tr")!
    expect(within(row).getByText("api.anthropic.com")).toBeInTheDocument()
    expect(within(row).getByText("github.com/acme/web")).toBeInTheDocument()
    expect(within(row).getByText("1,200 / 300")).toBeInTheDocument()
    // The workspace view has no workspace column.
    expect(screen.queryByRole("columnheader", { name: "Workspace" })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Export" }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "CSV" }))

    await waitFor(() =>
      expect(spy.mock.calls.some(([url]) => String(url) === "/api/privacy/audit-log/export?format=csv")).toBe(true),
    )
  })

  it("warns when the export stopped at the server's row cap", async () => {
    mockApi({
      "GET /api/privacy": PRIVACY,
      "GET /api/privacy/audit-log": AUDIT,
      "GET /api/privacy/audit-log/export": () =>
        new Response("time,workspace\r\n", {
          status: 200,
          headers: { "X-Truncated": "true", "X-Export-Limit": "100000" },
        }),
    })
    renderWithProviders(<App />, { route: "/privacy?tab=audit" })

    await screen.findByText("anthropic/claude-sonnet-4-5")
    await userEvent.click(screen.getByRole("button", { name: "Export" }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "CSV" }))

    expect(
      await screen.findByText("Export limited to the newest 100,000 requests. Narrow the filters to export the rest."),
    ).toBeInTheDocument()
  })

  it("filters the audit log and its export by period", async () => {
    const spy = mockApi({
      "GET /api/privacy": PRIVACY,
      "GET /api/privacy/audit-log": AUDIT,
      "GET /api/privacy/audit-log/export": () => new Response("time,workspace\r\n", { status: 200 }),
    })
    const urls = () => spy.mock.calls.map(([url]) => String(url))
    renderWithProviders(<App />, { route: "/privacy?tab=audit" })

    await screen.findByText("anthropic/claude-sonnet-4-5")
    await userEvent.click(screen.getByRole("button", { name: "Filters" }))
    await userEvent.click(screen.getByRole("combobox", { name: "Period" }))
    await userEvent.click(await screen.findByRole("option", { name: "Last 7 days" }))

    expect(await screen.findByRole("button", { name: "Remove Period filter" })).toBeInTheDocument()
    expect(screen.getByText("Last 7 days", { selector: "span.font-normal" })).toBeInTheDocument()
    await waitFor(() => expect(urls().some((url) => /^\/api\/privacy\/audit-log\?from=[^&]+Z&page=1&limit=/.test(url))).toBe(true))

    await userEvent.click(screen.getByRole("combobox", { name: "Period" }))
    await userEvent.click(await screen.findByRole("option", { name: "Custom range" }))
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } })
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-30" } })

    // Local day boundaries, so the range is the days picked in the viewer's zone.
    const range = new URLSearchParams({
      from: new Date("2026-11-01T00:00:00").toISOString(),
      to: new Date("2026-11-30T23:59:59.999").toISOString(),
    }).toString()
    expect(await screen.findByText("2026-11-01 to 2026-11-30")).toBeInTheDocument()
    await waitFor(() => expect(urls()).toContain(`/api/privacy/audit-log?${range}&page=1&limit=10`))

    await userEvent.keyboard("{Escape}")
    await userEvent.click(screen.getByRole("button", { name: "Export" }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "CSV" }))
    await waitFor(() => expect(urls()).toContain(`/api/privacy/audit-log/export?${range}&format=csv`))
  })

  it("leaves out a custom day the date input cannot parse yet", async () => {
    const spy = mockApi({ "GET /api/privacy": PRIVACY, "GET /api/privacy/audit-log": AUDIT })
    const urls = () => spy.mock.calls.map(([url]) => String(url))
    renderWithProviders(<App />, { route: "/privacy?tab=audit" })

    await screen.findByText("anthropic/claude-sonnet-4-5")
    await userEvent.click(screen.getByRole("button", { name: "Filters" }))
    await userEvent.click(screen.getByRole("combobox", { name: "Period" }))
    await userEvent.click(await screen.findByRole("option", { name: "Custom range" }))
    // Chrome lets the year take up to 6 digits while it is typed.
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "20261-11-01" } })
    expect(screen.getByLabelText("From")).toHaveValue("20261-11-01")
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-30" } })

    const to = new URLSearchParams({ to: new Date("2026-11-30T23:59:59.999").toISOString() }).toString()
    expect(await screen.findByText("until 2026-11-30")).toBeInTheDocument()
    await waitFor(() => expect(urls()).toContain(`/api/privacy/audit-log?${to}&page=1&limit=10`))
  })

  it("applies a reversed custom range in order and clears it with its chip", async () => {
    const spy = mockApi({ "GET /api/privacy": PRIVACY, "GET /api/privacy/audit-log": AUDIT })
    const urls = () => spy.mock.calls.map(([url]) => String(url))
    renderWithProviders(<App />, { route: "/privacy?tab=audit" })

    await screen.findByText("anthropic/claude-sonnet-4-5")
    await userEvent.click(screen.getByRole("button", { name: "Filters" }))
    await userEvent.click(screen.getByRole("combobox", { name: "Period" }))
    await userEvent.click(await screen.findByRole("option", { name: "Custom range" }))
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-01" } })
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-30" } })

    const range = new URLSearchParams({
      from: new Date("2026-11-01T00:00:00").toISOString(),
      to: new Date("2026-11-30T23:59:59.999").toISOString(),
    }).toString()
    expect(await screen.findByText("2026-11-01 to 2026-11-30")).toBeInTheDocument()
    await waitFor(() => expect(urls()).toContain(`/api/privacy/audit-log?${range}&page=1&limit=10`))

    await userEvent.keyboard("{Escape}")
    await userEvent.click(screen.getByRole("button", { name: "Remove Period filter" }))
    expect(screen.queryByText("2026-11-01 to 2026-11-30")).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Filters" }))
    await userEvent.click(screen.getByRole("combobox", { name: "Period" }))
    await userEvent.click(await screen.findByRole("option", { name: "Custom range" }))
    expect(screen.getByLabelText("From")).toHaveValue("")
    expect(screen.getByLabelText("To")).toHaveValue("")
  })

  it("exports a preset period counted from the export, not from when it was picked", async () => {
    const picked = Date.parse("2026-12-11T09:00:30Z")
    const now = vi.spyOn(Date, "now").mockReturnValue(picked)
    try {
      const spy = mockApi({
        "GET /api/privacy": PRIVACY,
        "GET /api/privacy/audit-log": AUDIT,
        "GET /api/privacy/audit-log/export": () => new Response("time,workspace\r\n", { status: 200 }),
      })
      const urls = () => spy.mock.calls.map(([url]) => String(url))
      renderWithProviders(<App />, { route: "/privacy?tab=audit" })

      await screen.findByText("anthropic/claude-sonnet-4-5")
      await userEvent.click(screen.getByRole("button", { name: "Filters" }))
      await userEvent.click(screen.getByRole("combobox", { name: "Period" }))
      await userEvent.click(await screen.findByRole("option", { name: "Last 24 hours" }))
      // Rounded down to the minute so the list's query key holds still.
      await waitFor(() => expect(urls()).toContain("/api/privacy/audit-log?from=2026-12-10T09%3A00%3A00.000Z&page=1&limit=10"))

      now.mockReturnValue(picked + 2 * 3_600_000)
      await userEvent.keyboard("{Escape}")
      await userEvent.click(screen.getByRole("button", { name: "Export" }))
      await userEvent.click(await screen.findByRole("menuitem", { name: "CSV" }))
      await waitFor(() =>
        expect(urls()).toContain("/api/privacy/audit-log/export?from=2026-12-10T11%3A00%3A00.000Z&format=csv"),
      )
    } finally {
      now.mockRestore()
    }
  })

  it("opens the audit log tab from the URL", async () => {
    mockApi({ "GET /api/privacy": PRIVACY, "GET /api/privacy/audit-log": AUDIT })
    renderWithProviders(<App />, { route: "/privacy?tab=audit" })

    expect(await screen.findByText("anthropic/claude-sonnet-4-5")).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Audit log" })).toHaveAttribute("aria-selected", "true")
  })

  it("is read-only for members, without the audit log", async () => {
    mockApi({
      "GET /api/auth/me": { user: testUser, workspaces: [{ ...personalWorkspace, role: "member" }] },
      "GET /api/workspaces": { workspaces: [{ ...personalWorkspace, role: "member" }] },
      "GET /api/privacy": PRIVACY,
    })
    // A member asking for the audit tab lands on the policy.
    renderWithProviders(<App />, { route: "/privacy?tab=audit" })

    expect(await screen.findByRole("heading", { name: "Privacy" })).toBeInTheDocument()
    expect(await screen.findByRole("combobox", { name: "Allowed providers" })).toBeDisabled()
    expect(screen.queryByRole("button", { name: "Save privacy settings" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "30 days" })).not.toBeInTheDocument()
    expect(screen.getByText("Only workspace owners and admins can change these settings.")).toBeInTheDocument()
    expect(screen.queryByRole("tab", { name: "Audit log" })).not.toBeInTheDocument()
  })
})

describe("Instance admin pages", () => {
  function adminApi(routes: Record<string, unknown> = {}) {
    return mockApi({
      "GET /api/auth/me": { user: admin },
      "GET /api/admin/settings": { settings: { ...OPEN, auditRetentionDays: null }, env: { reviewRetentionDays: 60 } },
      "GET /api/admin/audit-log": AUDIT,
      ...routes,
    })
  }

  it("lists one Instance settings page in the sidebar", async () => {
    adminApi()
    renderWithProviders(<App />, { route: "/admin/settings" })

    expect(await screen.findByRole("link", { name: "Instance settings" })).toHaveAttribute("href", "/admin/settings")
    // The audit log is a tab of that page, not its own menu item.
    expect(screen.queryByRole("link", { name: "Audit log" })).not.toBeInTheDocument()
  })

  it("saves the instance policy, showing the environment fallback", async () => {
    const spy = adminApi({
      "PUT /api/admin/settings": (init?: RequestInit) =>
        jsonResponse(200, { settings: JSON.parse(String(init?.body)), env: { reviewRetentionDays: 60 } }),
    })
    renderWithProviders(<App />, { route: "/admin/settings" })

    expect(await screen.findByText(/REVIEW_RETENTION_DAYS from the server environment \(60 days\)/)).toBeInTheDocument()
    const direct = screen.getByRole("switch", { name: "Allow direct member additions" })
    expect(direct).not.toBeChecked()
    await userEvent.click(direct)
    const hosts = screen.getByLabelText("Allowed hosts")
    await userEvent.type(hosts, "ollama.internal:11434{Enter}")
    await userEvent.type(screen.getByLabelText("Audit log retention (days)"), "365")
    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))

    // An earlier test's toast may still be on screen, so the request is what is checked.
    await waitFor(() => expect(spy.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true))
    expect(bodyOf(spy, "/api/admin/settings", "PUT")).toEqual({
      allowedProviders: [],
      allowedHosts: ["ollama.internal:11434"],
      localOnly: false,
      retentionDays: null,
      auditRetentionDays: 365,
      allowDirectMemberAdd: true,
    })
  })

  it("shows the audit log of every workspace in its tab", async () => {
    adminApi()
    renderWithProviders(<App />, { route: "/admin/settings" })

    expect(await screen.findByText("Privacy policy")).toBeInTheDocument()
    expect(screen.queryByText("anthropic/claude-sonnet-4-5")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("tab", { name: "Audit log" }))

    const row = (await screen.findByText("anthropic/claude-sonnet-4-5")).closest("tr")!
    expect(screen.getByRole("columnheader", { name: "Workspace" })).toBeInTheDocument()
    expect(within(row).getByText("Ada Lovelace")).toBeInTheDocument()
  })

  it("sends the old audit log address to its tab", async () => {
    adminApi()
    renderWithProviders(<App />, { route: "/admin/audit-log" })

    expect(await screen.findByText("anthropic/claude-sonnet-4-5")).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Audit log" })).toHaveAttribute("aria-selected", "true")
  })

  it("sends members back to Home", async () => {
    mockApi({ "GET /api/connections": { connections: [], availableApps: [] } })
    renderWithProviders(<App />, { route: "/admin/settings?tab=audit" })

    expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument()
  })
})

describe("Privacy policy form", () => {
  const SAVED: PolicyLayer = { ...OPEN, allowedHosts: ["a.internal"] }
  const ELSEWHERE: PolicyLayer = { ...OPEN, allowedHosts: ["b.internal"] }

  // Stands in for the query: "Change elsewhere" is a refetch bringing another
  // admin's save; onSave updates the values before resolving, as the mutation does.
  function Harness(props: { onSave?: (layer: PolicyLayer) => PolicyLayer }) {
    const [values, setValues] = useState(SAVED)
    return (
      <>
        <button type="button" onClick={() => setValues(ELSEWHERE)}>
          Change elsewhere
        </button>
        <PrivacyPolicyForm
          scope="workspace"
          values={values}
          onSave={async ({ auditRetentionDays: _audit, allowDirectMemberAdd: _direct, ...layer }) =>
            setValues(props.onSave ? props.onSave(layer) : layer)
          }
        />
      </>
    )
  }

  async function addHost(host: string) {
    await userEvent.type(screen.getByRole("textbox", { name: "Allowed hosts" }), `${host}{Enter}`)
  }

  it("keeps unsaved edits when the policy changes elsewhere, and loads the latest on request", async () => {
    mockApi({})
    renderWithProviders(<Harness />)

    await addHost("c.internal")
    await userEvent.click(screen.getByRole("button", { name: "Change elsewhere" }))

    expect(screen.getByText(/These settings were changed elsewhere/)).toBeInTheDocument()
    expect(screen.getByText("c.internal")).toBeInTheDocument()
    expect(screen.getByText("a.internal")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Load latest" }))
    expect(screen.queryByText(/These settings were changed elsewhere/)).not.toBeInTheDocument()
    expect(screen.queryByText("c.internal")).not.toBeInTheDocument()
    expect(screen.getByText("b.internal")).toBeInTheDocument()
  })

  it("follows a change elsewhere silently while there are no edits", async () => {
    mockApi({})
    renderWithProviders(<Harness />)

    expect(await screen.findByText("a.internal")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Change elsewhere" }))

    expect(screen.getByText("b.internal")).toBeInTheDocument()
    expect(screen.queryByText(/These settings were changed elsewhere/)).not.toBeInTheDocument()
  })

  it("takes its own save's answer without calling it a change elsewhere", async () => {
    mockApi({})
    // The server normalises hosts, so the answer differs from what was sent.
    const onSave = vi.fn((layer: PolicyLayer) => ({ ...layer, allowedHosts: layer.allowedHosts.map((host) => host.toLowerCase()) }))
    renderWithProviders(<Harness onSave={onSave} />)

    await addHost("C.Internal")
    await userEvent.click(screen.getByRole("button", { name: "Save privacy settings" }))

    // Asserted on the form rather than the toast: earlier tests' toasts share sonner's store.
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(await screen.findByText("c.internal")).toBeInTheDocument()
    expect(screen.queryByText(/These settings were changed elsewhere/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save privacy settings" })).toBeDisabled()
  })
})
