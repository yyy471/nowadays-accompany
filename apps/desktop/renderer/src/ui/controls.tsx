import { createContext, forwardRef, useContext, useId, useImperativeHandle, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Icon } from './icons';

const FieldContext = createContext<{ id: string; hintId?: string; errorId?: string; invalid?: boolean } | undefined>(undefined);
const classes = (...items: Array<string | undefined | false>) => items.filter(Boolean).join(' ');

export type ControlButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean };

/** 忙碌保留焦点，并拦截鼠标或键盘产生的重复点击。 */
export const ControlButton = forwardRef<HTMLButtonElement, ControlButtonProps>(
  ({ type = 'button', busy = false, disabled, 'aria-busy': ariaBusy, 'aria-disabled': ariaDisabled, onClick, ...props }, ref) => {
    const blocked = busy || disabled || ariaDisabled === true || ariaDisabled === 'true';
    return <button {...props} ref={ref} type={type} disabled={disabled && !busy}
      aria-busy={busy || ariaBusy} aria-disabled={busy || ariaDisabled}
      onClick={event => {
        if (blocked) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        onClick?.(event);
      }} />;
  }
);
ControlButton.displayName = 'ControlButton';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({ className, id, 'aria-describedby': describedBy, 'aria-invalid': invalid, type = 'text', ...props }, ref) => {
    const field = useContext(FieldContext);
    const special = ['checkbox', 'radio', 'file', 'hidden', 'range', 'color'].includes(type);
    return <input {...props} ref={ref} type={type} id={id ?? field?.id}
      aria-describedby={classes(describedBy, field?.hintId, field?.errorId) || undefined}
      aria-invalid={invalid ?? field?.invalid}
      className={classes(special ? `ui-input-${type}` : 'ui-input', className)} />;
  }
);
Input.displayName = 'Input';

export const Checkbox = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>>(
  (props, ref) => <Input {...props} ref={ref} type="checkbox" />
);
Checkbox.displayName = 'Checkbox';

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, id, 'aria-describedby': describedBy, 'aria-invalid': invalid, ...props }, ref) => {
    const field = useContext(FieldContext);
    return <select {...props} ref={ref} id={id ?? field?.id}
      aria-describedby={classes(describedBy, field?.hintId, field?.errorId) || undefined}
      aria-invalid={invalid ?? field?.invalid}
      className={classes('ui-select', className)} />;
  }
);
Select.displayName = 'Select';

type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & { variant?: 'default' | 'inline' };

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ variant = 'default', className, id, 'aria-describedby': describedBy, 'aria-invalid': invalid, ...props }, ref) => {
    const field = useContext(FieldContext);
    return <textarea {...props} ref={ref} id={id ?? field?.id}
      aria-describedby={classes(describedBy, field?.hintId, field?.errorId) || undefined}
      aria-invalid={invalid ?? field?.invalid}
      className={classes(variant === 'inline' ? 'ui-textarea-inline' : 'ui-textarea', className)} />;
  }
);
Textarea.displayName = 'Textarea';

export interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  id?: string;
  className?: string;
}

export function Field({ label, hint, error, children, id, className }: FieldProps) {
  const generated = useId();
  const fieldId = id ?? `field-${generated}`;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const errorId = error ? `${fieldId}-error` : undefined;
  return <FieldContext.Provider value={{ id: fieldId, hintId, errorId, invalid: errorId ? true : undefined }}>
    <div className={classes('field', errorId ? 'field-invalid' : undefined, className)}>
      <label className="field-label" htmlFor={fieldId}>{label}</label>
      {children}
      {hint ? <span className="field-hint" id={hintId}>{hint}</span> : null}
      {error ? <span className="field-error" id={errorId}>{error}</span> : null}
    </div>
  </FieldContext.Provider>;
}

export function SettingRow({ className, ...props }: FieldProps) {
  return <Field {...props} className={classes('ui-setting-row', className)} />;
}

type SearchInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  label: string;
  /** 受控检索时可提供可键盘操作的清除入口。 */
  clear?: { label: string; onClear: () => void; className?: string };
};

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  ({ label, className, clear, ...props }, ref) => {
    const input = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => input.current!, []);
    return <div className={classes('ui-search', className)} data-clearable={clear ? '' : undefined}>
      <Icon name="search" size={16} />
      <Input {...props} type="search" ref={input} aria-label={label} />
      {clear && !props.disabled && !props.readOnly && String(props.value ?? '').length > 0 &&
        <ControlButton className={classes('ui-search-clear', clear.className)} aria-label={clear.label} title={clear.label}
          onClick={() => {
            clear.onClear();
            input.current?.focus({ preventScroll: true });
          }}>
          <Icon name="close" size={15} />
        </ControlButton>}
    </div>;
  }
);
SearchInput.displayName = 'SearchInput';
