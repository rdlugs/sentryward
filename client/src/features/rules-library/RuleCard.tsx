import { Check, Plug, Regex } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { SeverityBadge } from "@/features/reviews/badges"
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

// One rule in the grid; the whole card opens its detail.
export function RuleCard(props: { rule: LibraryRuleSummary; packTitle?: string; onOpen: () => void }) {
  const { rule } = props
  const added = rule.addedTo.length
  return (
    <Card className="relative h-full transition-colors hover:bg-muted/40">
      <CardHeader className="gap-3">
        <CardTitle>
          <button type="button" onClick={props.onOpen} className="text-left after:absolute after:inset-0 focus-visible:outline-none">
            {rule.title}
          </button>
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-x-2 font-mono text-xs">
          <span>{rule.id}</span>
          {props.packTitle && <span className="font-sans">· {props.packTitle}</span>}
        </CardDescription>
        <RuleBadges rule={rule} />
        {added > 0 && (
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            <Check className="size-3.5 text-emerald-600" />
            {added === 1 ? `Added to ${rule.addedTo[0]!.label}` : `Added to ${added} places`}
          </p>
        )}
      </CardHeader>
    </Card>
  )
}
