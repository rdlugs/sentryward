import { describe, expect, it } from "vitest"
import { hostMatches, hostsOutsideInstance, patternCovers } from "./hostPatterns"

// The cases are copied from server/tests/privacy-policy.test.ts: the client
// copy must decide exactly as the server does.
describe("hostMatches", () => {
  const at = (hostname: string, port = "443") => ({ hostname, port })

  it("matches exact hosts case-insensitively", () => {
    expect(hostMatches("api.openai.com", at("api.openai.com"))).toBe(true)
    expect(hostMatches("API.OpenAI.com", at("api.openai.com"))).toBe(true)
    expect(hostMatches("api.openai.com", at("evil-api.openai.com"))).toBe(false)
  })

  it("matches wildcards below the domain but not the apex", () => {
    expect(hostMatches("*.example.com", at("llm.example.com"))).toBe(true)
    expect(hostMatches("*.example.com", at("a.b.example.com"))).toBe(true)
    expect(hostMatches("*.example.com", at("example.com"))).toBe(false)
    expect(hostMatches("*.example.com", at("badexample.com"))).toBe(false)
  })

  it("checks the port only when the pattern names one", () => {
    expect(hostMatches("ollama.lan:11434", at("ollama.lan", "11434"))).toBe(true)
    expect(hostMatches("ollama.lan:11434", at("ollama.lan", "443"))).toBe(false)
    expect(hostMatches("ollama.lan", at("ollama.lan", "11434"))).toBe(true)
  })

  it("matches bracketed IPv6 literals", () => {
    expect(hostMatches("[fd00::1]:8080", at("fd00::1", "8080"))).toBe(true)
  })
})

describe("patternCovers", () => {
  it("allows an equal or narrower workspace pattern", () => {
    expect(patternCovers("llm.example.com", "llm.example.com")).toBe(true)
    expect(patternCovers("*.example.com", "llm.example.com")).toBe(true)
    expect(patternCovers("*.example.com", "*.eu.example.com")).toBe(true)
    expect(patternCovers("llm.example.com", "llm.example.com:8080")).toBe(true)
  })

  it("refuses a wider one", () => {
    expect(patternCovers("llm.example.com", "*.example.com")).toBe(false)
    expect(patternCovers("*.eu.example.com", "*.example.com")).toBe(false)
    expect(patternCovers("llm.example.com:8080", "llm.example.com")).toBe(false)
    expect(patternCovers("llm.example.com", "other.example.com")).toBe(false)
  })
})


describe("hostsOutsideInstance", () => {
  it("lists hosts no instance pattern covers", () => {
    expect(hostsOutsideInstance(["*.internal", "llm.example.com:8080"], ["a.internal", "llm.example.com", "x.lan"])).toEqual([
      "llm.example.com",
      "x.lan",
    ])
  })

  it("lists none when the instance does not restrict hosts", () => {
    expect(hostsOutsideInstance([], ["anything.example.com"])).toEqual([])
  })
})
