import type { LinkedRepository } from "./api"

export interface LinkedRow {
  repo: string
  // "" reads the repository's default branch.
  ref: string
}

export function toLinkedRows(links: LinkedRepository[]): LinkedRow[] {
  return links.map((link) => ({ repo: link.repo, ref: link.ref ?? "" }))
}

// Rows without a repository are not saved.
export function linkedList(rows: LinkedRow[]): LinkedRepository[] {
  return rows
    .filter((row) => row.repo.trim())
    .map((row) => (row.ref.trim() ? { repo: row.repo.trim(), ref: row.ref.trim() } : { repo: row.repo.trim() }))
}
