import { CheckCircle2, ChevronRight, Plug, Regex } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { SeverityBadge } from "@/features/reviews/badges"
import { SEVERITY_BORDER } from "@/features/reviews/severity"
import { cn } from "@/lib/utils"
import { languageLabel, type LibraryRuleSummary } from "./api"

export function LanguageBadges({ languages }: { languages: string[] }) {
  if (!languages.length) return <Badge variant="outline">Any language</Badge>
  return (
    <>
      {languages.map((language) => (
        <Badge key={language} variant="outline">
          {languageLabel(language)}
        </Badge>
      ))}
    </>
  )
}

export function RuleBadges({ rule }: { rule: LibraryRuleSummary }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <SeverityBadge severity={rule.severity} />
      <LanguageBadges languages={rule.languages} />
      {rule.plugAndPlay && (
        <Badge variant="secondary">
          <Plug />
          Plug and play
        </Badge>
      )}
      {rule.hasPattern && (
        <Badge variant="secondary">
          <Regex />
          No model needed
        </Badge>
      )}
    </div>
  )
}

function addedText(rule: LibraryRuleSummary): string | undefined {
  const added = rule.addedTo.length
  if (!added) return undefined
  return added === 1 ? `Added to ${rule.addedTo[0]!.label}` : `Added to ${added} places`
}

// One rule in the grid; the whole card opens its detail. The left edge carries
// the severity, so a page of cards can be scanned without reading badges.
export function RuleCard(props: { rule: LibraryRuleSummary; packTitle?: string; onOpen: () => void }) {
  const { rule } = props
  const added = addedText(rule)
  return (
    <Card
      className={cn(
        "group relative h-full gap-3 border-l-4 px-5 py-4 transition-colors hover:bg-muted/40 has-focus-visible:ring-2 has-focus-visible:ring-ring",
        SEVERITY_BORDER[rule.severity],
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="leading-snug font-medium">
          {/* Stretched over the card, so the whole card is one target with one accessible name. */}
          <button type="button" onClick={props.onOpen} className="text-left after:absolute after:inset-0 focus-visible:outline-none">
            {rule.title}
          </button>
        </h3>
        <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden />
      </div>
      <p className="line-clamp-2 text-sm text-muted-foreground">{rule.why}</p>
      <RuleBadges rule={rule} />
      <div className="mt-auto flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t pt-3 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          <span className="font-mono">{rule.id}</span>
          {props.packTitle && <span> · {props.packTitle}</span>}
        </span>
        {added && (
          <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="size-3.5" aria-hidden />
            {added}
          </span>
        )}
      </div>
    </Card>
  )
}
