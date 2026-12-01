"use client";

import { useActionState, useRef, useState } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PinInput } from "@/components/ui/pin-input";
import { loginAction, setupPinAction, type LoginState } from "./actions";

export function LoginForm({
  next,
  needsSetup,
}: {
  next: string;
  needsSetup: boolean;
}) {
  const [loginState, loginFormAction, loginPending] = useActionState<
    LoginState,
    FormData
  >(loginAction, {});
  const [setupState, setupFormAction, setupPending] = useActionState<
    LoginState,
    FormData
  >(setupPinAction, {});

  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const formRef = useRef<HTMLFormElement>(null);

  const state = needsSetup ? setupState : loginState;
  const pending = needsSetup ? setupPending : loginPending;
  const invalid = Boolean(state.error);
  const mismatch = needsSetup && confirm.length === 6 && pin !== confirm;
  const ready = needsSetup
    ? pin.length === 6 && confirm.length === 6 && pin === confirm
    : pin.length === 6;

  function submit() {
    formRef.current?.requestSubmit();
  }

  function submitLogin(value: string) {
    if (value.length !== 6 || pending) return;
    const hidden = formRef.current?.querySelector<HTMLInputElement>(
      'input[name="pin"]',
    );
    if (hidden) hidden.value = value;
    submit();
  }

  function submitSetup(value: string) {
    if (value.length !== 6 || pin.length !== 6 || value !== pin || pending) return;
    const hiddenPin = formRef.current?.querySelector<HTMLInputElement>(
      'input[name="pin"]',
    );
    const hiddenConfirm = formRef.current?.querySelector<HTMLInputElement>(
      'input[name="confirm"]',
    );
    if (hiddenPin) hiddenPin.value = pin;
    if (hiddenConfirm) hiddenConfirm.value = value;
    submit();
  }

  return (
    <form
      ref={formRef}
      action={needsSetup ? setupFormAction : loginFormAction}
      className="mt-8 space-y-5"
    >
      <input type="hidden" name="next" value={next} />
      <input type="hidden" name="pin" value={pin} />
      {needsSetup ? <input type="hidden" name="confirm" value={confirm} /> : null}

      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-faint">
            {needsSetup ? "Create your PIN" : "Enter your PIN"}
          </p>
          <span className="text-[10.5px] text-faint">6 digits</span>
        </div>

        <div
          key={state.error ?? (needsSetup ? "setup" : "login")}
          className={invalid ? "motion-safe:animate-[shake_0.35s_ease]" : ""}
        >
          <PinInput
            value={pin}
            onChange={setPin}
            autoFocus
            disabled={pending}
            invalid={invalid}
            aria-label={needsSetup ? "Create 6-digit PIN" : "6-digit PIN"}
            onComplete={needsSetup ? undefined : submitLogin}
          />
        </div>

        {needsSetup ? (
          <div className="space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-faint">
              Confirm PIN
            </p>
            <PinInput
              value={confirm}
              onChange={setConfirm}
              size="compact"
              disabled={pending}
              invalid={invalid || mismatch}
              aria-label="Confirm 6-digit PIN"
              onComplete={submitSetup}
            />
          </div>
        ) : null}

        <div className="min-h-[18px]">
          {state.error ? (
            <p role="alert" className="text-center text-[12px] text-red">
              {state.error}
            </p>
          ) : mismatch ? (
            <p className="text-center text-[12px] text-red">PINs do not match.</p>
          ) : (
            <p className="text-center text-[11px] text-faint">
              {needsSetup
                ? "No default PIN. Choose something only you know."
                : "It submits itself when the last digit lands."}
            </p>
          )}
        </div>
      </div>

      <Button
        type="submit"
        variant="gold"
        size="lg"
        className="group w-full"
        disabled={pending || !ready}
      >
        {pending ? (
          <>
            <Loader2 size={15} className="animate-spin" aria-hidden /> Working
          </>
        ) : (
          <>
            {needsSetup ? "Set PIN & enter" : "Enter"}
            <ArrowRight
              size={15}
              aria-hidden
              className="transition-transform group-hover:translate-x-0.5"
            />
          </>
        )}
      </Button>

      <div className="flex items-center justify-center gap-2 text-[10.5px] text-faint">
        <span className="h-1 w-1 rounded-full bg-gold/70" aria-hidden />
        {needsSetup
          ? "First launch · you choose the PIN"
          : "Forgot it? No reset link — this is a single-owner system."}
      </div>
    </form>
  );
}
