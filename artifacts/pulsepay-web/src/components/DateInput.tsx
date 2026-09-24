import { useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import {
  DATE_INPUT_MAX_LENGTH,
  DATE_INPUT_PLACEHOLDER,
  formatDateInput,
  parseDateInput,
  toDateInputDisplay,
  type DateInputRule,
} from "@workspace/date-input";

type DateInputProps = {
  value: string;
  onChange: (iso: string) => void;
  rule?: DateInputRule;
  className?: string;
  "data-testid"?: string;
  id?: string;
  disabled?: boolean;
  "aria-invalid"?: boolean;
};

export function DateInput({
  value,
  onChange,
  rule = {},
  className,
  ...rest
}: DateInputProps) {
  const [display, setDisplay] = useState(() => toDateInputDisplay(value));

  useEffect(() => {
    const parsed = parseDateInput(display, rule);
    const represented = parsed.ok ? parsed.iso : "";
    if (value !== represented) setDisplay(toDateInputDisplay(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return (
    <Input
      type="text"
      inputMode="numeric"
      autoComplete="off"
      placeholder={DATE_INPUT_PLACEHOLDER}
      maxLength={DATE_INPUT_MAX_LENGTH}
      className={className}
      value={display}
      onChange={(e) => {
        const next = formatDateInput(e.target.value);
        setDisplay(next);
        const parsed = parseDateInput(next, rule);
        onChange(parsed.ok ? parsed.iso : "");
      }}
      {...rest}
    />
  );
}
