import { Icon } from './Icon';

export type NoticeKind = 'info' | 'success' | 'warning' | 'error';
export type NoticeData = { kind: NoticeKind; message: string };

export function Notice({ value, dismiss }: { value: NoticeData | null; dismiss: () => void }) {
  const urgent = value?.kind === 'error';
  return (
    <div className={value ? 'toast show' : 'toast'} data-kind={value?.kind}
      role={urgent ? 'alert' : 'status'} aria-atomic="true">
      {value && <>
        <Icon name={value.kind} width={19} height={19} />
        <span>{value.message}</span>
        {(urgent || value.kind === 'warning') &&
          <button type="button" aria-label="通知を閉じる" onClick={dismiss}>
            <Icon name="close" width={20} height={20} />
          </button>}
      </>}
    </div>
  );
}
