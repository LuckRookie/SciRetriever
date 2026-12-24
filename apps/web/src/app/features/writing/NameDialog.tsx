import { useState } from "react";
import { Button, Dialog, TextField } from "../../components/index.js";
import { errorMessage } from "../../strings.js";

/** One name asked for: a manuscript's title, a file's place. */
export function NameDialog({
  title,
  label,
  hint,
  value: first,
  action,
  sameAllowed = false,
  check = () => null,
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  hint?: string;
  value: string;
  action: string;
  /** The name proposed is one to take, not the one it has. */
  sameAllowed?: boolean;
  /** Why this name cannot be, or null. */
  check?: (value: string) => string | null;
  onSubmit: (value: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(first),
    [failure, setFailure] = useState<string | null>(null),
    [pending, setPending] = useState(false);
  const submit = async () => {
    const name = value.trim();
    if (!name || pending) return;
    if (name === first && !sameAllowed) return onClose();
    const wrong = check(name);
    if (wrong) return setFailure(wrong);
    setPending(true);
    try {
      await onSubmit(name);
      onClose();
    } catch (error) {
      setFailure(errorMessage(error));
      setPending(false);
    }
  };
  return (
    <Dialog
      title={title}
      isOpen
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      footer={
        <>
          <Button onPress={onClose} isDisabled={pending}>
            取消
          </Button>
          <Button
            variant="primary"
            isPending={pending}
            isDisabled={!value.trim()}
            onPress={submit}
          >
            {action}
          </Button>
        </>
      }
    >
      <TextField
        label={label}
        {...(hint ? { description: hint } : {})}
        {...(failure ? { errorMessage: failure } : {})}
        width="full"
        value={value}
        onChange={(next) => {
          setValue(next);
          setFailure(null);
        }}
        autoFocus
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing)
            void submit();
        }}
      />
    </Dialog>
  );
}
