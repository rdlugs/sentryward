import { useEffect, useEffectEvent, type ReactNode } from "react"
import { Controller, useForm, type Control, type DeepPartial, type FieldErrors, type Resolver } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { Loader2, RefreshCw, RotateCcw, TriangleAlert } from "lucide-react"
import { toast } from "sonner"
import { z } from "zod"
import { cn } from "cn"
import { MultiSelect } from "@/components/MultiSelect"
import { TagInput } from "@/components/TagInput"
import { UnsavedChangesDialog } from "@/components/UnsavedChangesDialog"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group"
import { Switch } from "@/components/ui/switch"
import { applyServerErrors } from "@/features/auth/applyServerErrors"
import { saveBarClass } from "@/features/config/saveBarClass"
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes"
import { LLM_PROVIDERS } from "@/features/llm-connections/providers"
import { plural } from "@/lib/plural"
import { PROVIDER_OPTIONS, type InstanceSettings, type PolicyLayer, type PolicyStale } from "./api"
import { hostsOutsideInstance, normalizeHostPattern } from "./hostPatterns"

// Days are typed as text so an empty box can mean "no limit".
const daysField = z
  .string()
  .trim()
  .refine((value) => value === "" || (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 3650), {
    message: "Enter 1 to 3650 days, or leave empty",
  })

const policySchema = z.object({
  allowedProviders: z.array(z.enum(["anthropic", "openai", "google", "ollama"])),
  allowedHosts: z.array(z.string()),
  localOnly: z.boolean(),
  allowDirectMemberAdd: z.boolean(),
  retentionDays: daysField,
  auditRetentionDays: daysField,
})
type PolicyInput = z.infer<typeof policySchema>

const RETENTION_PRESETS = [30, 90, 365]

const toText = (days: number | null | undefined) => (days == null ? "" : String(days))
const toDays = (text: string) => (text.trim() === "" ? null : Number(text))

// What the instance allows, read by the resolver on every validation.
interface InstanceLimits {
  instanceHosts: string[]
  instanceRetention: number | null
}

const schemaResolver = zodResolver(policySchema)

// The instance checks run in the resolver rather than onSubmit so that, after a
// refused save, revalidating on each edit keeps their messages in step with the
// values: an error set by hand would be cleared by the next schema pass while
// the value is still refused. Caught here so both fields show it at once
// without a round trip; the server checks too, with the same wording for hosts.
const policyResolver: Resolver<PolicyInput, InstanceLimits> = async (values, context, options) => {
  const result = await schemaResolver(values, context, options)
  const errors: FieldErrors<PolicyInput> = { ...result.errors }
  const limits = context ?? { instanceHosts: [], instanceRetention: null }
  const retentionDays = toDays(values.retentionDays)
  if (!errors.retentionDays && limits.instanceRetention !== null && retentionDays !== null) {
    if (retentionDays > limits.instanceRetention) {
      errors.retentionDays = {
        type: "instance",
        message: `Must be at most ${plural(limits.instanceRetention, "day")} (the instance limit)`,
      }
    }
  }
  // Normalized and deduplicated as the server stores them, so the message
  // reads exactly as the server's would.
  const outsideHosts = [
    ...new Set(hostsOutsideInstance(limits.instanceHosts, values.allowedHosts).map(normalizeHostPattern)),
  ]
  if (!errors.allowedHosts && outsideHosts.length) {
    errors.allowedHosts = { type: "instance", message: `Not allowed on this instance: ${outsideHosts.join(", ")}` }
  }
  return Object.keys(errors).length ? { values: {}, errors } : result
}

function toInput(values: PolicyLayer & { auditRetentionDays?: number | null; allowDirectMemberAdd?: boolean }): PolicyInput {
  return {
    allowedProviders: values.allowedProviders,
    allowedHosts: values.allowedHosts,
    localOnly: values.localOnly,
    allowDirectMemberAdd: values.allowDirectMemberAdd ?? false,
    retentionDays: toText(values.retentionDays),
    auditRetentionDays: toText(values.auditRetentionDays),
  }
}

// formState.defaultValues is deeply partial, so compare field by field.
function sameInput(a: DeepPartial<PolicyInput> | undefined, b: PolicyInput) {
  return (
    a !== undefined &&
    String(a.allowedProviders) === String(b.allowedProviders) &&
    String(a.allowedHosts) === String(b.allowedHosts) &&
    a.localOnly === b.localOnly &&
    a.allowDirectMemberAdd === b.allowDirectMemberAdd &&
    a.retentionDays === b.retentionDays &&
    a.auditRetentionDays === b.auditRetentionDays
  )
}

function InstanceBadge() {
  return (
    <Badge variant="secondary" className="font-normal">
      Set by instance
    </Badge>
  )
}

// A saved value the instance has since narrowed past: it has no effect, and a
// save is refused until it is removed, so say so before the admin presses Save.
function StaleWarning(props: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-sm text-amber-700 dark:text-amber-400">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" />
      <span>{props.children}</span>
    </p>
  )
}

const listed = (items: string[]) => items.join(", ")

// A days box with a unit suffix and one-click presets. The last preset clears
// the box; presets above `max` (the instance limit) are disabled.
function RetentionField(props: {
  control: Control<PolicyInput>
  name: "retentionDays" | "auditRetentionDays"
  label: string
  // The section heading already says "retention"; the input's name keeps it.
  accessibleLabel: string
  foreverLabel: string
  hint: string
  max?: number | null
  // Set when the value is longer than the instance allows.
  warning?: (value: string) => string | null
  disabled?: boolean
}) {
  const { max, disabled } = props
  return (
    <Controller
      control={props.control}
      name={props.name}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid}>
          <FieldLabel htmlFor={props.name}>{props.label}</FieldLabel>
          <div className="flex flex-wrap items-center gap-2">
            <InputGroup className="w-40">
              <InputGroupInput
                {...field}
                id={props.name}
                aria-label={props.accessibleLabel}
                inputMode="numeric"
                placeholder={props.foreverLabel}
                disabled={disabled}
                aria-invalid={fieldState.invalid}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupText>days</InputGroupText>
              </InputGroupAddon>
            </InputGroup>
            {!disabled && (
              <div className="flex flex-wrap gap-1" role="group" aria-label={`${props.accessibleLabel} presets`}>
                {RETENTION_PRESETS.map((days) => (
                  <Button
                    key={days}
                    type="button"
                    size="sm"
                    variant={field.value === String(days) ? "secondary" : "ghost"}
                    disabled={max != null && days > max}
                    onClick={() => field.onChange(String(days))}
                  >
                    {days} days
                  </Button>
                ))}
                {/* An empty workspace value follows the instance, so it only means forever without a limit. */}
                <Button
                  type="button"
                  size="sm"
                  variant={field.value === "" ? "secondary" : "ghost"}
                  onClick={() => field.onChange("")}
                >
                  {max == null ? "Forever" : "Instance limit"}
                </Button>
              </div>
            )}
          </div>
          <FieldDescription>{props.hint}</FieldDescription>
          {props.warning?.(field.value) && <StaleWarning>{props.warning(field.value)}</StaleWarning>}
          {fieldState.invalid && <FieldError errors={[fieldState.error]} />}
        </Field>
      )}
    />
  )
}

// Edits one policy layer. The workspace form shows the instance's values it
// can only narrow; the instance form adds the audit log's retention.
export function PrivacyPolicyForm(props: {
  scope: "instance" | "workspace"
  values: PolicyLayer | InstanceSettings
  // The instance layer, shown read-only above the workspace's own fields.
  instance?: PolicyLayer
  // Saved workspace values the instance no longer allows.
  stale?: PolicyStale
  // REVIEW_RETENTION_DAYS, used while the instance leaves retention unset.
  envRetentionDays?: number | null
  readOnly?: boolean
  onSave: (values: InstanceSettings) => Promise<unknown>
}) {
  const { scope, instance, readOnly } = props
  const instanceRetention = instance?.retentionDays ?? null
  const instanceProviders = instance?.allowedProviders ?? []
  const instanceHosts = instance?.allowedHosts ?? []
  const form = useForm<PolicyInput, InstanceLimits>({
    resolver: policyResolver,
    context: { instanceHosts, instanceRetention },
    defaultValues: toInput(props.values),
  })
  const { reset } = form
  const dirty = form.formState.isDirty
  const submitting = form.formState.isSubmitting
  // The form's baseline is what it was last reset to; `values` moving away
  // from it while there are edits means a save elsewhere (another tab, another
  // admin, the instance page).
  const latest = toInput(props.values)
  const changedElsewhere = dirty && !submitting && !sameInput(form.formState.defaultValues, latest)

  // A save elsewhere refreshes the form, unless the admin has unsaved edits
  // here: a refetch on window focus must not silently discard them. Our own
  // save refreshes `values` too (the mutation sets the query data before it
  // resolves), so while submitting the answer becomes the new baseline. Rerun
  // on `dirty` too, so undoing every edit picks up what was held back.
  const onValues = useEffectEvent((values: typeof props.values) => {
    if ((submitting || !dirty) && !sameInput(form.formState.defaultValues, toInput(values))) reset(toInput(values))
  })
  useEffect(() => onValues(props.values), [props.values, dirty])

  function loadLatest() {
    reset(toInput(props.values))
  }

  async function onSubmit(values: PolicyInput) {
    // The instance limits were checked by policyResolver before this runs.
    const retentionDays = toDays(values.retentionDays)
    try {
      await props.onSave({
        allowedProviders: values.allowedProviders,
        allowedHosts: values.allowedHosts,
        localOnly: values.localOnly,
        allowDirectMemberAdd: values.allowDirectMemberAdd,
        retentionDays,
        auditRetentionDays: toDays(values.auditRetentionDays),
      })
      // What was saved is the new baseline, even when the server's answer is
      // unchanged and so never reaches the effect above.
      reset(values)
      toast.success("Privacy settings saved")
    } catch (error) {
      applyServerErrors(error, form.setError)
    }
  }

  const retentionHint =
    scope === "instance"
      ? props.envRetentionDays
        ? `Empty uses REVIEW_RETENTION_DAYS from the server environment (${plural(props.envRetentionDays, "day")}).`
        : "Empty keeps review data forever."
      : instanceRetention
        ? `Empty follows the instance (${plural(instanceRetention, "day")}); a value can only be shorter.`
        : "Empty keeps review data forever."

  const stale = props.stale
  const retentionWarning =
    scope === "workspace" && instanceRetention !== null
      ? (value: string) =>
          /^\d+$/.test(value.trim()) && Number(value) > instanceRetention
            ? `Longer than the instance limit (${plural(instanceRetention, "day")}), so the limit applies. Shorten or clear it before saving.`
            : null
      : undefined

  const leaving = useUnsavedChanges(dirty && !readOnly, ["tab"])

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} noValidate className="flex flex-col gap-6">
      <UnsavedChangesDialog open={leaving.blocked} onKeep={leaving.keep} onDiscard={leaving.discard} />
      {changedElsewhere && (
        <Alert>
          <RefreshCw />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            These settings were changed elsewhere. Your unsaved edits are kept.
            <Button type="button" size="sm" variant="outline" onClick={loadLatest}>
              Load latest
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <FieldGroup>
        {scope === "instance" && (
          <Controller
            control={form.control}
            name="allowDirectMemberAdd"
            render={({ field }) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="allow-direct-member-add">Allow direct member additions</FieldLabel>
                  <FieldDescription>
                    Lets team admins list every account's name and email and add people without acceptance.
                    When off, adding a member requires an exact email and an invitation they accept.
                  </FieldDescription>
                </FieldContent>
                <Switch
                  id="allow-direct-member-add"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                  disabled={readOnly}
                />
              </Field>
            )}
          />
        )}
        <FieldSet>
          <FieldLegend>Where code can be sent</FieldLegend>
          <FieldDescription>Reviews that would call anything else fail with the reason, before sending.</FieldDescription>
          <FieldGroup>
            <div className="grid items-start gap-6 md:grid-cols-2">
              <Controller
                control={form.control}
                name="allowedProviders"
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={`${scope}-providers`}>Allowed providers</FieldLabel>
                    <MultiSelect
                      id={`${scope}-providers`}
                      values={field.value}
                      onValuesChange={(values) => field.onChange(values as PolicyInput["allowedProviders"])}
                      options={PROVIDER_OPTIONS.map((option) => {
                        const blocked = instanceProviders.length > 0 && !instanceProviders.includes(option.value)
                        return {
                          ...option,
                          icon: LLM_PROVIDERS[option.value].icon,
                          // A blocked provider saved earlier can still be removed.
                          disabled: blocked && !field.value.includes(option.value),
                          badge: blocked ? (
                            <Badge variant="outline" className="ml-auto font-normal">
                              Blocked by instance
                            </Badge>
                          ) : undefined,
                        }
                      })}
                      placeholder={instanceProviders.length ? "Any the instance allows" : "Any provider"}
                      disabled={readOnly}
                      aria-invalid={fieldState.invalid}
                    />
                    <FieldDescription>Leave empty to allow every provider.</FieldDescription>
                    {(() => {
                      const blocked = field.value.filter((provider) => stale?.allowedProviders.includes(provider))
                      return blocked.length > 0 ? (
                        <StaleWarning>
                          No longer allowed by the instance, so {blocked.length === 1 ? "it has" : "they have"} no
                          effect:{" "}
                          {listed(blocked.map((provider) => LLM_PROVIDERS[provider].label))}. Remove{" "}
                          {blocked.length === 1 ? "it" : "them"} before saving.
                        </StaleWarning>
                      ) : null
                    })()}
                    {fieldState.invalid && <FieldError errors={[fieldState.error]} />}
                  </Field>
                )}
              />
              <Controller
                control={form.control}
                name="localOnly"
                render={({ field }) => {
                  const locked = Boolean(instance?.localOnly)
                  return (
                    <FieldLabel htmlFor={`${scope}-local-only`}>
                      <Field orientation="horizontal" data-disabled={readOnly || locked}>
                        <FieldContent>
                          <FieldTitle>
                            Local only
                            {locked && <InstanceBadge />}
                          </FieldTitle>
                          <FieldDescription>
                            Only private or loopback endpoints, such as a self-hosted Ollama. Official provider APIs
                            are refused.
                          </FieldDescription>
                        </FieldContent>
                        <Switch
                          id={`${scope}-local-only`}
                          aria-label="Local only"
                          checked={locked || field.value}
                          onCheckedChange={field.onChange}
                          disabled={readOnly || locked}
                        />
                      </Field>
                    </FieldLabel>
                  )
                }}
              />
            </div>
            <Controller
              control={form.control}
              name="allowedHosts"
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={`${scope}-hosts`}>Allowed hosts</FieldLabel>
                  <TagInput
                    id={`${scope}-hosts`}
                    value={field.value}
                    onChange={field.onChange}
                    flagged={(host) =>
                      hostsOutsideInstance(instanceHosts, [host]).length ? "Not allowed by instance" : undefined
                    }
                    disabled={readOnly}
                    placeholder="e.g. ollama.internal:11434, *.example.com, then Enter"
                    aria-invalid={fieldState.invalid}
                  />
                  <FieldDescription>
                    Empty allows every host. Without a port, any port matches; *.example.com matches hosts below it.
                  </FieldDescription>
                  {(() => {
                    const blocked = field.value.filter((host) => stale?.allowedHosts.includes(host))
                    return blocked.length > 0 ? (
                      <StaleWarning>
                        Not covered by the instance's hosts, so {blocked.length === 1 ? "it has" : "they have"} no
                        effect: {listed(blocked)}. Remove {blocked.length === 1 ? "it" : "them"} before saving.
                      </StaleWarning>
                    ) : null
                  })()}
                  {instanceHosts.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
                      Instance allows:
                      {instanceHosts.map((host) => (
                        <Badge key={host} variant="outline" className="font-mono font-normal">
                          {host}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {fieldState.invalid && <FieldError errors={[fieldState.error]} />}
                </Field>
              )}
            />
          </FieldGroup>
        </FieldSet>
        <FieldSeparator />
        <FieldSet>
          <FieldLegend>Data retention</FieldLegend>
          <FieldDescription>
            Finished reviews older than this lose their stored result; changes idle this long also lose their findings
            and thread replies.
          </FieldDescription>
          <div className={cn("grid items-start gap-6", scope === "instance" && "md:grid-cols-2")}>
            <RetentionField
              control={form.control}
              name="retentionDays"
              label="Review data"
              accessibleLabel="Review data retention (days)"
              foreverLabel={scope === "workspace" && instanceRetention ? "Instance limit" : "No limit"}
              hint={retentionHint}
              max={instanceRetention}
              warning={retentionWarning}
              disabled={readOnly}
            />
            {scope === "instance" && (
              <RetentionField
                control={form.control}
                name="auditRetentionDays"
                label="Audit log"
                accessibleLabel="Audit log retention (days)"
                foreverLabel="Keep forever"
                hint="Applies to every workspace. Empty keeps the audit log forever."
                disabled={readOnly}
              />
            )}
          </div>
        </FieldSet>
      </FieldGroup>
      {!readOnly && (
        // Pinned while dirty, so Save is reachable from the top of the form.
        <div className={saveBarClass(dirty)}>
          <Button type="submit" disabled={submitting || !dirty}>
            {submitting && <Loader2 className="animate-spin" />}
            Save privacy settings
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={submitting || !dirty}
            onClick={loadLatest}
          >
            <RotateCcw />
            Reset
          </Button>
          {dirty && <span className="text-sm text-muted-foreground">Unsaved changes</span>}
        </div>
      )}
    </form>
  )
}
