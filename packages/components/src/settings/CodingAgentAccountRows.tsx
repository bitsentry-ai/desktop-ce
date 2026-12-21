import { useState, type ReactNode } from "react";
import type { AgentAccount, AgentSignInState } from "@bitsentry-ce/core/features/agent-usage";
import { useTranslation } from "@bitsentry-ce/i18n";
import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { Button } from "../ui/button";
import { buttonVariants } from "../ui/button.variants";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { agentNoticeText, connectedProviderCount, isAgentSignInRunning, maskEmail } from "./codingAgentAccounts";
import type { CodingAgentDefinition } from "./codingAgentRegistry";
import { SettingsDetailRow, SettingsSwitch } from "./SettingsMasterDetail";

type TranslationFunction = ReturnType<typeof useTranslation>["t"];

const OPENCODE_LOGIN_COMMAND = "opencode auth login";
const COPIED_FEEDBACK_MS = 2_000;

function focusPanel(node: HTMLDivElement | null): void {
  node?.focus();
}

function CopyButton({
  text,
  label,
  idleText,
  variant = "ghost",
}: {
  text: string;
  label: string;
  idleText?: string;
  variant?: "ghost" | "outline";
}) {
  const { t } = useTranslation();
  const { copied, confirmCopy } = useCopyFeedback(COPIED_FEEDBACK_MS);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const showCopied = copied && copiedText === text;
  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      aria-label={showCopied ? undefined : label}
      onClick={() => {
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopiedText(text);
            confirmCopy();
          })
          .catch(() => {});
      }}
    >
      {showCopied ? t("settings.codingAgents.copied") : (idleText ?? t("settings.codingAgents.copy"))}
    </Button>
  );
}

interface SignInFlowPanelProps {
  agent: CodingAgentDefinition;
  state: AgentSignInState;
  onCancel: () => void;
  onRetry: () => void;
}

/** The panel inside the Account row while a sign-in runs, and its failure state. */
export function CodingAgentSignInFlowPanel({ agent, state, onCancel, onRetry }: SignInFlowPanelProps) {
  const { t } = useTranslation();

  if (state.phase === "failed") {
    return (
      <div
        ref={focusPanel}
        tabIndex={-1}
        role="alert"
        className="mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-muted p-3 text-[12.5px] focus:outline-none"
      >
        <p className="min-w-0 flex-1 text-[hsl(var(--destructive-text))]">
          {agentNoticeText(t, state.notice) ?? t("settings.codingAgents.notice.signInFailed")}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {t("settings.codingAgents.tryAgain")}
        </Button>
      </div>
    );
  }

  if (!isAgentSignInRunning(state)) return null;

  return (
    <div
      ref={focusPanel}
      tabIndex={-1}
      role="region"
      aria-label={t("settings.codingAgents.finishSigningIn")}
      aria-live="polite"
      className="mx-4 mb-3 rounded-lg bg-muted p-3 text-[12.5px] focus:outline-none"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[12rem] flex-1">
          <p className="text-[13px] font-medium text-foreground">{t("settings.codingAgents.finishSigningIn")}</p>
          <p className="text-xs text-muted-foreground">
            {t("settings.codingAgents.weOpenedSignInPage", { provider: agent.signInPageName })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {state.url !== undefined && (
            <a
              href={state.url}
              target="_blank"
              rel="noreferrer noopener"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              {t("settings.codingAgents.openPageAgain")}
            </a>
          )}
          {state.url !== undefined && (
            <CopyButton
              text={state.url}
              label={t("settings.codingAgents.copyLink")}
              idleText={t("settings.codingAgents.copyLink")}
              variant="outline"
            />
          )}
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t("common.actions.cancel")}
          </Button>
        </div>
      </div>
      {state.userCode !== undefined && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">{t("settings.codingAgents.ifPageAsksForCode")}</span>
          <span className="font-mono text-base font-semibold tracking-[0.12em] text-foreground">{state.userCode}</span>
          <CopyButton text={state.userCode} label={t("settings.codingAgents.copyCode")} />
        </div>
      )}
    </div>
  );
}

function SignedInEmail({ email }: { email: string }) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  return (
    <button
      type="button"
      aria-pressed={revealed}
      aria-label={revealed ? t("settings.codingAgents.hideAddress") : t("settings.codingAgents.showAddress")}
      onClick={() => {
        setRevealed((current) => !current);
      }}
      className="rounded-sm underline decoration-dotted underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {revealed ? email : maskEmail(email)}
    </button>
  );
}

function signedInDescription(t: TranslationFunction, account: AgentAccount): string | undefined {
  if (account.plan !== undefined && account.plan !== "") {
    return t("settings.codingAgents.planSubscription", { plan: account.plan });
  }
  if (account.method === "api_key") return t("settings.codingAgents.apiKey");
  return undefined;
}

interface SignOutConfirmProps {
  agent: CodingAgentDefinition;
  pending: boolean;
  onConfirm: () => void;
}

function SignOutButton({ agent, pending, onConfirm }: SignOutConfirmProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={pending}
        onClick={() => {
          setOpen(true);
        }}
      >
        {t("settings.codingAgents.signOut")}
      </Button>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("settings.codingAgents.signOutTitle", { provider: agent.displayName })}</AlertDialogTitle>
          <AlertDialogDescription>{t("settings.codingAgents.signOutDescription")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{t("settings.codingAgents.signOut")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface CodingAgentAccountRowProps {
  agent: CodingAgentDefinition;
  account: AgentAccount | undefined;
  /** Set when reading the account failed outright. */
  accountError: string | null;
  signInState: AgentSignInState | undefined;
  signOutPending: boolean;
  onSignIn: () => void;
  onCancelSignIn: (flowId: string) => void;
  onSignOut: () => void;
  onCheckAgain: () => void;
}

function OpenCodeAccountText() {
  const { t } = useTranslation();
  return (
    <>
      <span className="block">{t("settings.codingAgents.openCodeSignsInItself")}</span>
      <span className="mt-1 flex flex-wrap items-center gap-1.5">
        <code className="rounded bg-muted px-1 font-mono text-[11.5px] text-foreground">{OPENCODE_LOGIN_COMMAND}</code>
        <CopyButton text={OPENCODE_LOGIN_COMMAND} label={t("settings.codingAgents.copyCommand")} />
      </span>
    </>
  );
}

interface AccountRowContent {
  title: ReactNode;
  description?: ReactNode;
  controls?: ReactNode;
}

function accountRowContent(
  t: TranslationFunction,
  props: CodingAgentAccountRowProps,
): AccountRowContent | null {
  const { agent, account, accountError, signInState, signOutPending, onSignIn, onSignOut, onCheckAgain } = props;
  if (accountError !== null) {
    return {
      title: t("settings.codingAgents.couldNotCheckSignIn"),
      description: accountError,
      controls: (
        <Button type="button" variant="outline" size="sm" onClick={onCheckAgain}>
          {t("settings.codingAgents.checkAgain")}
        </Button>
      ),
    };
  }
  if (account === undefined) return null;
  if (!account.installed) {
    return {
      title: t("settings.codingAgents.notInstalled"),
      description: t("settings.localCliProviders.binaryNotFoundOnPath", { binary: agent.binaryName }),
    };
  }
  const providerCount = connectedProviderCount(account);
  if (agent.id === "opencode" || (providerCount !== null && !account.canSignIn)) {
    return {
      title: t("settings.codingAgents.notice.providersConnected", { count: providerCount ?? 0 }),
      description: <OpenCodeAccountText />,
    };
  }
  if (account.signedIn === null) {
    return {
      title: t("settings.codingAgents.couldNotCheckSignIn"),
      description: agentNoticeText(t, account.notice) ?? undefined,
      controls: (
        <Button type="button" variant="outline" size="sm" onClick={onCheckAgain}>
          {t("settings.codingAgents.checkAgain")}
        </Button>
      ),
    };
  }
  const running = isAgentSignInRunning(signInState);
  if (account.signedIn) {
    let title: ReactNode = t("settings.codingAgents.signedIn");
    if (account.email !== undefined && account.email !== "") {
      title = (
        <>
          {t("settings.codingAgents.signedInAs")} <SignedInEmail email={account.email} />
        </>
      );
    }
    let controls: ReactNode;
    if (account.canSignIn || account.canSignOut) {
      controls = (
        <>
          {account.canSignIn && (
            <Button type="button" variant="outline" size="sm" disabled={running} onClick={onSignIn}>
              {t("settings.codingAgents.changeAccount")}
            </Button>
          )}
          {account.canSignOut && <SignOutButton agent={agent} pending={signOutPending} onConfirm={onSignOut} />}
        </>
      );
    }
    return { title, description: signedInDescription(t, account), controls };
  }
  if (!account.canSignIn) {
    return {
      title: t("settings.codingAgents.notSignedIn"),
      description: agentNoticeText(t, account.notice) ?? undefined,
    };
  }
  return {
    title: t("settings.codingAgents.notSignedIn"),
    description: t("settings.codingAgents.signInWithAccount", { provider: agent.displayName }),
    controls: (
      <Button type="button" size="sm" disabled={running} onClick={onSignIn}>
        {t("settings.codingAgents.signIn")}
      </Button>
    ),
  };
}

/** The Account row: who is signed in, and sign in, change account and sign out where the agent allows it. */
export function CodingAgentAccountRow(props: CodingAgentAccountRowProps) {
  const { t } = useTranslation();
  const content = accountRowContent(t, props);
  if (content === null) return null;
  const { agent, signInState, onCancelSignIn, onSignIn } = props;
  let footer: ReactNode = null;
  if (signInState !== undefined) {
    footer = (
      <CodingAgentSignInFlowPanel
        agent={agent}
        state={signInState}
        onCancel={() => {
          onCancelSignIn(signInState.flowId);
        }}
        onRetry={onSignIn}
      />
    );
  }
  return (
    <SettingsDetailRow
      title={content.title}
      description={content.description}
      footer={footer}
    >
      {content.controls}
    </SettingsDetailRow>
  );
}

/** The Usage access row: whether the app may read this agent's local session history. */
export function CodingAgentUsageAccessRow({
  agent,
  allowed,
  pending,
  onChange,
}: {
  agent: CodingAgentDefinition;
  allowed: boolean;
  pending: boolean;
  onChange: (allowed: boolean) => void;
}) {
  const { t } = useTranslation();
  const switchId = `coding-agent-${agent.id}-usage-access`;
  let description = t("settings.codingAgents.usageAccessDescription");
  if (agent.id === "opencode") {
    description = `${description} ${t("settings.codingAgents.usageAccessOpenCodeKey")}`;
  }
  return (
    <SettingsDetailRow
      title={t("settings.codingAgents.usageAccess")}
      htmlFor={switchId}
      description={description}
    >
      <SettingsSwitch
        id={switchId}
        checked={allowed}
        disabled={pending}
        onCheckedChange={onChange}
        label={t("settings.codingAgents.usageAccessFor", { provider: agent.displayName })}
      />
    </SettingsDetailRow>
  );
}
