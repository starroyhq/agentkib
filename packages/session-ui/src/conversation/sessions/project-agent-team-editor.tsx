import type { ProjectAgentTeamTemplate } from "@agentkib/web-client";
import { Plus, Trash2 } from "lucide-react";
import { useSessionPlatform } from "../../session-platform";
import { OperationDisclosure } from "./operation-layout";
import type { projectAgentTeamCopy } from "./project-agent-team-copy";

type Template = ProjectAgentTeamTemplate;
type Copy = ReturnType<typeof projectAgentTeamCopy>;
type Collection = "roles" | "positions" | "rules";

export function validTeamTemplate(template: Template) {
  return (
    !!template.label.trim() &&
    template.roles.every(
      (role) =>
        !!role.label.trim() &&
        !!role.description.trim() &&
        role.judgments.every(({ label }) => !!label.trim()),
    ) &&
    template.rules.every(
      (rule) =>
        !!rule.label.trim() &&
        rule.stages.every(({ userApproval, roles }) => userApproval || roles.length),
    )
  );
}

export function forkTeamTemplate(
  template: Template,
  roleLabel: (roleId: string) => string,
): Template {
  const { builtin: _, ...definition } = template;
  return {
    ...definition,
    templateId: `custom-${crypto.randomUUID()}`,
    label: "",
    roles: definition.roles.map((role) => ({ ...role, label: roleLabel(role.roleId) })),
  };
}

export function ProjectAgentTeamEditor({
  text,
  template,
  disabled,
  onChange,
}: {
  text: Copy;
  template: Template;
  disabled: boolean;
  onChange(template: Template): void;
}) {
  const { Button, Input, NativeCheckbox } = useSessionPlatform().components;
  function replace<Key extends Collection>(key: Key, index: number, value: Template[Key][number]) {
    onChange({ ...template, [key]: template[key].map((item, i) => (i === index ? value : item)) });
  }
  function remove(key: Collection, index: number) {
    onChange({ ...template, [key]: template[key].filter((_, i) => i !== index) });
  }
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-2">
      <label className="grid gap-1 text-sm">
        {text.templateName}
        <Input
          autoFocus
          maxLength={80}
          value={template.label}
          onChange={(event) => onChange({ ...template, label: event.target.value })}
        />
      </label>
      <OperationDisclosure title={text.role}>
        {template.roles.map((role, index) => {
          const { roleId, label, description, judgments } = role;
          const inUse =
            template.positions.some((item) => item.roleId === roleId) ||
            template.rules.some(({ stages }) => stages.some(({ roles }) => roles.includes(roleId)));
          return (
            <div key={roleId} className="grid gap-2 rounded-lg border p-2">
              <div className="flex items-end gap-2">
                <label className="grid min-w-0 flex-1 gap-1 text-sm">
                  {text.roleName}
                  <Input
                    maxLength={48}
                    value={label}
                    onChange={(event) =>
                      replace("roles", index, { ...role, label: event.target.value })
                    }
                  />
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={text.remove}
                  disabled={inUse}
                  onClick={() => remove("roles", index)}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
              <label className="grid gap-1 text-sm">
                {text.responsibility}
                <textarea
                  className="min-h-16 w-full rounded-md border bg-background px-2 py-1"
                  maxLength={280}
                  value={description}
                  onChange={(event) =>
                    replace("roles", index, { ...role, description: event.target.value })
                  }
                />
              </label>
              {judgments.map((judgment) => (
                <div key={judgment.id} className="flex items-center gap-2">
                  <Input
                    aria-label={text.judgment}
                    maxLength={80}
                    value={judgment.label}
                    onChange={(event) =>
                      replace("roles", index, {
                        ...role,
                        judgments: judgments.map((item) =>
                          item.id === judgment.id ? { ...item, label: event.target.value } : item,
                        ),
                      })
                    }
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={text.remove}
                    onClick={() =>
                      replace("roles", index, {
                        ...role,
                        judgments: judgments.filter(({ id }) => id !== judgment.id),
                      })
                    }
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit"
                disabled={judgments.length >= 8}
                onClick={() =>
                  replace("roles", index, {
                    ...role,
                    judgments: [...judgments, { id: `decision-${crypto.randomUUID()}`, label: "" }],
                  })
                }
              >
                <Plus aria-hidden />
                {text.judgment}
              </Button>
            </div>
          );
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit"
          disabled={template.roles.length >= 12}
          onClick={() =>
            onChange({
              ...template,
              roles: [
                ...template.roles,
                {
                  roleId: `role-${crypto.randomUUID()}`,
                  label: "",
                  description: "",
                  judgments: [],
                },
              ],
            })
          }
        >
          <Plus aria-hidden />
          {text.role}
        </Button>
      </OperationDisclosure>
      <OperationDisclosure title={text.roster}>
        {template.positions.map((position, index) => (
          <label key={position.positionId} className="flex items-center gap-2 text-sm">
            <span>{index + 1}.</span>
            <select
              aria-label={`${text.role} ${index + 1}`}
              className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5"
              value={position.roleId}
              onChange={(event) =>
                replace("positions", index, { ...position, roleId: event.target.value })
              }
            >
              {template.roles.map(({ roleId, label }) => (
                <option key={roleId} value={roleId}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        ))}
      </OperationDisclosure>
      <OperationDisclosure title={text.rules}>
        {template.rules.map((rule, index) => {
          const updateStage = (
            stageIndex: number,
            value: Template["rules"][number]["stages"][number],
          ) =>
            replace("rules", index, {
              ...rule,
              stages: rule.stages.map((item, i) => (i === stageIndex ? value : item)),
            });
          return (
            <div key={rule.ruleId} className="grid gap-2 rounded-lg border p-2">
              <div className="flex items-center gap-2">
                <Input
                  aria-label={text.rules}
                  maxLength={80}
                  value={rule.label}
                  onChange={(event) =>
                    replace("rules", index, { ...rule, label: event.target.value })
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={text.remove}
                  onClick={() => remove("rules", index)}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
              {rule.stages.map((stage, i) => (
                <fieldset key={i} className="grid gap-1 rounded-md border p-2">
                  <legend className="px-1 text-sm">
                    {text.stage} {i + 1}
                  </legend>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-1.5 text-sm">
                      <NativeCheckbox
                        checked={stage.userApproval === true}
                        onChange={(event) =>
                          updateStage(
                            i,
                            event.target.checked
                              ? { roles: [], userApproval: true }
                              : { roles: [] },
                          )
                        }
                      />
                      {text.userApproval}
                    </label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={text.remove}
                      disabled={rule.stages.length === 1}
                      onClick={() =>
                        replace("rules", index, {
                          ...rule,
                          stages: rule.stages.filter((_, stageIndex) => stageIndex !== i),
                        })
                      }
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                  {!stage.userApproval && (
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      {template.roles.map(({ roleId, label }) => (
                        <label key={roleId} className="flex items-center gap-1.5 text-sm">
                          <NativeCheckbox
                            checked={stage.roles.includes(roleId)}
                            disabled={stage.roles.length >= 8 && !stage.roles.includes(roleId)}
                            onChange={(event) =>
                              updateStage(i, {
                                roles: event.target.checked
                                  ? [...stage.roles, roleId]
                                  : stage.roles.filter((id) => id !== roleId),
                              })
                            }
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit"
                disabled={rule.stages.length >= 10}
                onClick={() =>
                  replace("rules", index, { ...rule, stages: [...rule.stages, { roles: [] }] })
                }
              >
                <Plus aria-hidden />
                {text.stage}
              </Button>
            </div>
          );
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit"
          disabled={template.rules.length >= 16}
          onClick={() =>
            onChange({
              ...template,
              rules: [
                ...template.rules,
                {
                  ruleId: `rule-${crypto.randomUUID()}`,
                  label: "",
                  stages: [{ roles: [] }],
                },
              ],
            })
          }
        >
          <Plus aria-hidden />
          {text.rules}
        </Button>
      </OperationDisclosure>
    </fieldset>
  );
}
