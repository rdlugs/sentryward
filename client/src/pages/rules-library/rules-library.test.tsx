import { describe, expect, it } from "vitest"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { App } from "@/App"
import { jsonResponse, renderWithProviders } from "@/test/renderWithProviders"
import { mockApi, personalWorkspace, testUser } from "@/test/apiRoutes"
import type { LibraryList, LibraryPack, LibraryRuleDetail, LibraryRuleSummary } from "@/features/rules-library/api"

const secrets: LibraryRuleSummary = {
  id: "no-secrets-in-logs",
  version: 1,
  title: "Keep secrets out of logs",
  severity: "critical",
  category: "security",
  languages: [],
  pack: "security",
  plugAndPlay: true,
  hasPattern: false,
  addedTo: [],
}

const bareExcept: LibraryRuleSummary = {
  id: "python-no-bare-except",
  version: 1,
  title: "No bare except",
  severity: "major",
  category: "reliability",
  languages: ["python"],
  pack: "python",
  plugAndPlay: true,
  hasPattern: true,
  addedTo: [{ targetKey: "global", repositoryId: null, path: null, label: "Global", libraryVersion: 1 }],
}

const secretsDetail: LibraryRuleDetail = {
  ...secrets,
  why: "Logs are copied to many systems.",
  instructions: "Do not log secrets.",
  paths: [],
  pattern: null,
  goodExample: 'logger.info("login", { email })',
  badExample: 'logger.info("login", { email, password })',
}

const packs = [
  { id: "security", title: "Security hardening", description: "Input validation and secrets.", featured: true, ruleCount: 1 },
  { id: "python", title: "Python", description: "Python pitfalls.", featured: false, ruleCount: 1 },
]

const securityPack: LibraryPack = { ...packs[0]!, rules: [secrets, { ...secrets, id: "strong-password-hashing", title: "Hash passwords" }], ruleCount: 2 }

const list = (rules: LibraryRuleSummary[], extra: Partial<LibraryList> = {}): LibraryList => ({
  rules,
  total: rules.length,
  page: 1,
  pageSize: 24,
  facets: { severity: { critical: 1, major: 1 }, language: { python: 1 }, pack: { security: 1, python: 1 }, plugAndPlay: 2 },
  packs,
  ...extra,
})

const repo = (id: string, fullPath: string, extra: Record<string, unknown> = {}) => ({
  id,
  connectionId: "c1",
  account: { login: "dev", provider: "github", host: "github.com" },
  externalId: id,
  fullPath,
  defaultBranch: "main",
  webUrl: `https://github.com/${fullPath}`,
  enabled: true,
  settings: {},
  settingsRevision: `${id}-rev`,
  directories: [],
  followGlobal: false,
  linkedRepositories: [],
  position: null,
  ...extra,
})

const base = {
  "GET /api/rules/library": list([secrets, bareExcept]),
  "GET /api/rules/library/packs": { packs: [securityPack, { ...packs[1]!, rules: [bareExcept] }] },
  "GET /api/repos": {
    repos: [
      repo("11111111-1111-4111-8111-111111111111", "acme/web", { directories: [{ path: "services/api", settings: {} }] }),
      repo("22222222-2222-4222-8222-222222222222", "acme/legacy", { followGlobal: true }),
    ],
  },
  "GET /api/rule-suggestions/counts": { counts: { pending: 0, approved: 0, discarded: 0 } },
}

describe("Rules library page", () => {
  it("lists rules with their badges, featured packs and where they were added", async () => {
    mockApi(base)
    renderWithProviders(<App />, { route: "/rules-library" })

    expect(await screen.findByRole("button", { name: "Keep secrets out of logs" })).toBeInTheDocument()
    expect(screen.getByText("2 rules", { selector: "p" })).toBeInTheDocument()
    expect(screen.getByText("Added to Global")).toBeInTheDocument()
    expect(screen.getAllByText("Plug and play").length).toBeGreaterThan(0)
    expect(screen.getByText("No model needed")).toBeInTheDocument()
    // Featured packs only, until a pack is filtered on.
    const packsSection = screen.getByRole("region", { name: "Packs" })
    expect(within(packsSection).getByText("Security hardening")).toBeInTheDocument()
    expect(within(packsSection).queryByText("Python")).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Rules library" })).toBeInTheDocument()
  })

  it("sends filters to the server and reads them from the URL", async () => {
    const fetchSpy = mockApi({
      ...base,
      "GET /api/rules/library": () => jsonResponse(200, list([secrets])),
    })
    renderWithProviders(<App />, { route: "/rules-library?plugAndPlay=true" })
    await screen.findByRole("button", { name: "Keep secrets out of logs" })
    expect(screen.getByRole("switch", { name: "Plug and play" })).toBeChecked()

    await userEvent.click(screen.getByRole("combobox", { name: "Severity" }))
    await userEvent.click(await screen.findByRole("option", { name: /critical/ }))
    await userEvent.type(screen.getByRole("textbox", { name: "Search rules" }), "logs{Enter}")

    await waitFor(() =>
      expect(fetchSpy.mock.calls.map(([url]) => String(url))).toContainEqual(
        expect.stringContaining("/api/rules/library?q=logs&severity=critical&plugAndPlay=true"),
      ),
    )
  })

  it("shows a rule's detail and adds it to several targets", async () => {
    let posted: unknown
    mockApi({
      ...base,
      "GET /api/rules/library/no-secrets-in-logs": { rule: secretsDetail },
      "POST /api/rules/library/no-secrets-in-logs/add": (init?: RequestInit) => {
        posted = JSON.parse(String(init?.body))
        return jsonResponse(200, { added: ["global"], rule: secretsDetail })
      },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Keep secrets out of logs" }))

    const sheet = await screen.findByRole("dialog")
    expect(await within(sheet).findByText("Logs are copied to many systems.")).toBeInTheDocument()
    expect(within(sheet).getByText('logger.info("login", { email, password })')).toBeInTheDocument()

    await userEvent.click(within(sheet).getByRole("button", { name: "Add to my rules" }))
    expect(await within(sheet).findByText("Choose where to add the rule")).toBeInTheDocument()

    await userEvent.click(within(sheet).getByRole("combobox", { name: "Add to" }))
    await userEvent.click(await screen.findByRole("option", { name: /Global settings/ }))
    await userEvent.click(await screen.findByRole("option", { name: /acme\/web · services\/api/ }))
    // A repository following the global settings cannot take rules of its own.
    expect(screen.getByRole("option", { name: /^acme\/legacy/ })).toHaveAttribute("aria-disabled", "true")
    await userEvent.keyboard("{Escape}")
    await userEvent.click(within(sheet).getByRole("button", { name: "Add to my rules" }))

    await waitFor(() =>
      expect(posted).toEqual({ targets: ["global", { repositoryId: "11111111-1111-4111-8111-111111111111", path: "services/api" }] }),
    )
    expect(await screen.findByText(/Added no-secrets-in-logs to/)).toBeInTheDocument()
  })

  it("shows the server's reason when an add is refused", async () => {
    mockApi({
      ...base,
      "GET /api/rules/library/no-secrets-in-logs": { rule: secretsDetail },
      "POST /api/rules/library/no-secrets-in-logs/add": () =>
        jsonResponse(400, { message: "Validation failed", errors: { "rule.id": ["A rule named no-secrets-in-logs already exists there; choose another id"] } }),
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Keep secrets out of logs" }))
    const sheet = await screen.findByRole("dialog")
    await within(sheet).findByText("Logs are copied to many systems.")
    await userEvent.click(within(sheet).getByRole("combobox", { name: "Add to" }))
    await userEvent.click(await screen.findByRole("option", { name: /Global settings/ }))
    await userEvent.keyboard("{Escape}")
    await userEvent.click(within(sheet).getByRole("button", { name: "Add to my rules" }))
    expect(await within(sheet).findByText(/already exists there/)).toBeInTheDocument()
  })

  it("adds a pack, leaving out the rules unticked", async () => {
    let posted: unknown
    mockApi({
      ...base,
      "POST /api/rules/library/packs/security/add": (init?: RequestInit) => {
        posted = JSON.parse(String(init?.body))
        return jsonResponse(200, { targetKey: "global", added: ["no-secrets-in-logs"], alreadyPresent: [] })
      },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Add Security hardening pack" }))

    const dialog = await screen.findByRole("dialog")
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Hash passwords/ }))
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 rules" }))

    await waitFor(() => expect(posted).toEqual({ target: "global", exclude: ["strong-password-hashing"] }))
    expect(await screen.findByText("Added 1 rules to Global settings")).toBeInTheDocument()
  })

  it("lets members browse without adding", async () => {
    const member = [{ ...personalWorkspace, role: "member" }]
    mockApi({
      ...base,
      "GET /api/auth/me": { user: testUser, workspaces: member },
      "GET /api/workspaces": { workspaces: member },
      "GET /api/rules/library/no-secrets-in-logs": { rule: secretsDetail },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Keep secrets out of logs" }))
    const sheet = await screen.findByRole("dialog")
    expect(await within(sheet).findByText("Ask a workspace owner or admin to add this rule.")).toBeInTheDocument()
    expect(within(sheet).queryByRole("button", { name: "Add to my rules" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Add Security hardening pack" })).not.toBeInTheDocument()
  })
})
