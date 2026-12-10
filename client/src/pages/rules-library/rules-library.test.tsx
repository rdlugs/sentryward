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
  why: "Logs are copied to many systems.",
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
  why: "A bare except swallows every error.",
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
    const web = "11111111-1111-4111-8111-111111111111"
    const api = "33333333-3333-4333-8333-333333333333"
    mockApi({
      ...base,
      "GET /api/repos": {
        repos: [...base["GET /api/repos"].repos, repo(api, "acme/api")],
      },
      "GET /api/rules/library/no-secrets-in-logs": { rule: secretsDetail },
      "POST /api/rules/library/no-secrets-in-logs/add": (init?: RequestInit) => {
        posted = JSON.parse(String(init?.body))
        return jsonResponse(200, { added: ["global"], rule: secretsDetail })
      },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Keep secrets out of logs" }))

    const sheet = await screen.findByRole("dialog")
    expect(await within(sheet).findByText("Do not log secrets.")).toBeInTheDocument()
    expect(within(sheet).getByText("Logs are copied to many systems.")).toBeInTheDocument()
    expect(within(sheet).getByText('logger.info("login", { email, password })')).toBeInTheDocument()

    await userEvent.click(within(sheet).getByRole("button", { name: "Add to my rules" }))
    expect(await within(sheet).findByText("Choose where to add the rule")).toBeInTheDocument()

    await userEvent.click(within(sheet).getByRole("combobox", { name: "Add to" }))
    // A repository following the global settings cannot take rules of its own.
    expect(await screen.findByRole("option", { name: /^acme\/legacy/ })).toHaveAttribute("aria-disabled", "true")

    // Global already reaches every repository and folder, so picking it rules them out.
    await userEvent.click(screen.getByRole("option", { name: /^Global settings/ }))
    const folder = () => screen.getByRole("option", { name: /acme\/web · services\/api/ })
    expect(folder()).toHaveAttribute("aria-disabled", "true")
    expect(folder()).toHaveTextContent("Covered by Global settings")
    expect(screen.getByRole("option", { name: /^acme\/api/ })).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(screen.getByRole("option", { name: /^Global settings/ }))

    // Two repositories do not overlap; one of them rules out its own folders and Global.
    await userEvent.click(screen.getByRole("option", { name: /^acme\/web$/ }))
    await userEvent.click(screen.getByRole("option", { name: /^acme\/api/ }))
    expect(folder()).toHaveAttribute("aria-disabled", "true")
    expect(folder()).toHaveTextContent("Covered by the repository's settings")
    expect(screen.getByRole("option", { name: /^Global settings/ })).toHaveAttribute("aria-disabled", "true")
    await userEvent.keyboard("{Escape}")
    await userEvent.click(within(sheet).getByRole("button", { name: "Add to my rules" }))

    await waitFor(() => expect(posted).toEqual({ targets: [{ repositoryId: web }, { repositoryId: api }] }))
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
    await within(sheet).findByText("Do not log secrets.")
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
        return jsonResponse(200, { targetKey: "global", added: ["no-secrets-in-logs"], alreadyPresent: [], inherited: [] })
      },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Add Security hardening pack" }))

    const dialog = await screen.findByRole("dialog")
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Hash passwords/ }))
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 rule" }))

    await waitFor(() => expect(posted).toEqual({ target: "global", exclude: ["strong-password-hashing"] }))
    expect(await screen.findByText("Added 1 rule to Global settings")).toBeInTheDocument()
  })

  it("searches as you type, without pressing Enter", async () => {
    const fetchSpy = mockApi(base)
    renderWithProviders(<App />, { route: "/rules-library" })
    await screen.findByRole("button", { name: "Keep secrets out of logs" })

    await userEvent.type(screen.getByRole("textbox", { name: "Search rules" }), "logs")
    await waitFor(() =>
      expect(fetchSpy.mock.calls.map(([url]) => String(url))).toContainEqual(expect.stringContaining("/api/rules/library?q=logs")),
    )
  })

  it("shows applied filters as chips and clears them all at once", async () => {
    const fetchSpy = mockApi(base)
    renderWithProviders(<App />, { route: "/rules-library?q=logs&severity=critical&pack=security" })
    await screen.findByRole("button", { name: "Keep secrets out of logs" })

    expect(screen.getByRole("button", { name: "Remove Severity filter" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Remove Pack filter" })).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Remove Severity filter" }))
    await waitFor(() =>
      expect(String(fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/rules/library?")).at(-1)?.[0])).toContain(
        "/api/rules/library?q=logs&pack=security",
      ),
    )

    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }))
    expect(screen.getByRole("textbox", { name: "Search rules" })).toHaveValue("")
    expect(screen.queryByRole("button", { name: "Remove Pack filter" })).not.toBeInTheDocument()
    await waitFor(() => expect(String(fetchSpy.mock.calls.at(-1)?.[0])).toMatch(/\/api\/rules\/library$/))
  })

  it("marks the pack being shown and clears it from its card", async () => {
    const fetchSpy = mockApi(base)
    renderWithProviders(<App />, { route: "/rules-library" })
    const packsSection = await screen.findByRole("region", { name: "Packs" })
    await userEvent.click(await within(packsSection).findByRole("button", { name: "Show rules" }))

    const clear = await within(packsSection).findByRole("button", { name: "Clear" })
    expect(clear).toHaveAttribute("aria-pressed", "true")
    await waitFor(() =>
      expect(fetchSpy.mock.calls.map(([url]) => String(url))).toContainEqual(expect.stringContaining("/api/rules/library?pack=security")),
    )

    await userEvent.click(clear)
    expect(await within(packsSection).findByRole("button", { name: "Show rules" })).toHaveAttribute("aria-pressed", "false")
  })

  it("shows every pack on request", async () => {
    mockApi(base)
    renderWithProviders(<App />, { route: "/rules-library" })
    const packsSection = await screen.findByRole("region", { name: "Packs" })
    await userEvent.click(await within(packsSection).findByRole("button", { name: "Show all packs (2)" }))
    expect(within(packsSection).getByText("Python")).toBeInTheDocument()
    expect(within(packsSection).getByRole("button", { name: "Show featured" })).toBeInTheDocument()
  })

  it("does not offer pack rules the chosen settings already have", async () => {
    const adopted = { targetKey: "global", repositoryId: null, path: null, label: "Global", libraryVersion: 1 }
    mockApi({
      ...base,
      "GET /api/rules/library/packs": {
        packs: [{ ...securityPack, rules: [{ ...secrets, addedTo: [adopted] }, securityPack.rules[1]!] }, { ...packs[1]!, rules: [bareExcept] }],
      },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    expect(await screen.findByText("1 of 2 in use")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Add Security hardening pack" }))

    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText("Already added")).toBeInTheDocument()
    expect(within(dialog).getByRole("checkbox", { name: /Keep secrets out of logs/ })).toBeDisabled()
    expect(within(dialog).getByRole("button", { name: "Add 1 rule" })).toBeEnabled()

    await userEvent.click(within(dialog).getByRole("button", { name: "Select none" }))
    expect(within(dialog).getByRole("button", { name: "Add 0 rules" })).toBeDisabled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Select all" }))
    expect(within(dialog).getByRole("button", { name: "Add 1 rule" })).toBeEnabled()
  })

  it("marks pack rules a broader layer already provides as inherited", async () => {
    const adopted = { targetKey: "global", repositoryId: null, path: null, label: "Global", libraryVersion: 1 }
    mockApi({
      ...base,
      "GET /api/rules/library/packs": {
        packs: [{ ...securityPack, rules: [{ ...secrets, addedTo: [adopted] }, securityPack.rules[1]!] }, { ...packs[1]!, rules: [bareExcept] }],
      },
      "POST /api/rules/library/packs/security/add": () =>
        jsonResponse(200, { targetKey: "11111111-1111-4111-8111-111111111111", added: ["strong-password-hashing"], alreadyPresent: [], inherited: [] }),
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Add Security hardening pack" }))

    const dialog = await screen.findByRole("dialog")
    await userEvent.click(within(dialog).getByRole("combobox", { name: "Add to" }))
    await userEvent.click(await screen.findByRole("option", { name: /^acme\/web$/ }))
    expect(within(dialog).getByText("Inherited")).toBeInTheDocument()
    expect(within(dialog).getByRole("checkbox", { name: /Keep secrets out of logs/ })).toBeDisabled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 rule" }))
    expect(await screen.findByText("Added 1 rule to acme/web")).toBeInTheDocument()
  })

  it("steps to the next and previous rule from the detail sheet", async () => {
    mockApi({
      ...base,
      "GET /api/rules/library/no-secrets-in-logs": { rule: secretsDetail },
      "GET /api/rules/library/python-no-bare-except": {
        rule: { ...bareExcept, instructions: "Catch specific exceptions.", paths: [], pattern: "except:", goodExample: null, badExample: null },
      },
    })
    renderWithProviders(<App />, { route: "/rules-library" })
    await userEvent.click(await screen.findByRole("button", { name: "Keep secrets out of logs" }))
    const sheet = await screen.findByRole("dialog")
    await within(sheet).findByText("Do not log secrets.")
    expect(within(sheet).getByText("1 of 2")).toBeInTheDocument()
    expect(within(sheet).getByRole("button", { name: "Previous rule" })).toBeDisabled()

    await userEvent.click(within(sheet).getByRole("button", { name: "Next rule" }))
    expect(await within(sheet).findByText("Catch specific exceptions.")).toBeInTheDocument()
    expect(within(sheet).getByRole("heading", { name: "No bare except" })).toBeInTheDocument()
    expect(within(sheet).getByRole("button", { name: "Next rule" })).toBeDisabled()

    await userEvent.click(within(sheet).getByRole("button", { name: "Previous rule" }))
    expect(await within(sheet).findByText("Do not log secrets.")).toBeInTheDocument()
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
