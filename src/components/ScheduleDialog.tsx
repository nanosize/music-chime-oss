import { useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import type { ChimeSchedule, ChimeSound, LibrarySound } from '../types';
import { BUILT_IN_SOUNDS, formatFileSize, MAX_CUSTOM_AUDIO_KILOBYTES } from '../lib/sounds';
import {IntervalBand, IntervalEditor} from './IntervalEditor';
import { Icon } from './Icon';
import { OfflineSettings, offlineSupported } from './OfflineSettings';
import { SpeakerSettings, type SpeakerSettingsProps } from './speaker/SpeakerSettings';

interface ScheduleDialogProps {
  open: boolean;
  notice: ReactNode;
  focusSpeaker: boolean;
  schedules: ChimeSchedule[];
  sounds: LibrarySound[];
  loadError: string;
  settingsReady: boolean;
  onRetryLoad: () => void;
  onClose: () => void;
  createScheduleDraft: () => ChimeSchedule | null;
  onAddSchedule: (schedule: ChimeSchedule) => Promise<string | null>;
  onUpdateSchedule: (id: string, changes: Partial<ChimeSchedule>) => Promise<string | null>;
  onDeleteSchedule: (id: string) => void;
  onPreviewSound: (sound: ChimeSound) => void;
  onPreviewStandardChime: () => void;
  onDeleteSound: (sound: LibrarySound) => void;
  onAddSoundFiles: (files: File[]) => void;
  onExport: () => void;
  onImport: (file: File) => void;
  speakerSync: SpeakerSettingsProps | null;
}

function SoundRow({
  sound,
  builtIn = false,
  onPreview,
  onDelete,
}: {
  sound: ChimeSound;
  builtIn?: boolean;
  onPreview: (sound: ChimeSound) => void;
  onDelete?: (sound: LibrarySound) => void;
}) {
  const librarySound = 'blob' in sound ? sound : null;
  return (
    <div className={`sound-row${builtIn ? ' builtin-sound-row' : ''}`}>
      <div className="sound-copy">
        <div className="sound-name" title={sound.name}>{sound.name}</div>
        <div className="sound-meta">
          {builtIn ? 'アプリ内蔵 · 削除できません' : formatFileSize(librarySound?.blob.size ?? 0)}
        </div>
      </div>
      <div className="sound-row-actions">
        <button type="button" className="icon-button" aria-label={`${sound.name}を試聴`} title="試聴" onClick={() => onPreview(sound)}>
          <Icon name="play" />
        </button>
        {librarySound && onDelete && (
          <button type="button" className="icon-button delete-button" aria-label={`${sound.name}をライブラリから削除`} title="ライブラリから削除" onClick={() => onDelete(librarySound)}>
            <Icon name="trash" />
          </button>
        )}
      </div>
    </div>
  );
}

const tabLabels = { schedule: 'スケジュール', library: '音源', offline: 'オフライン', speaker: 'スピーカー' };
type Tab = keyof typeof tabLabels;

function ScheduleEditor({
  schedule,
  sounds,
  onSave,
  isNew,
  onCancel,
  onPreview,
  onPreviewStandard,
}: {
  schedule: ChimeSchedule;
  sounds: LibrarySound[];
  onSave: (draft: ChimeSchedule, changes: Partial<ChimeSchedule>) => Promise<string | null>;
  isNew: boolean;
  onCancel: () => void;
  onPreview: (sound: ChimeSound) => void;
  onPreviewStandard: () => void;
}) {
  const [changes, setChanges] = useState<Partial<ChimeSchedule>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const draft = { ...schedule, ...changes, label: (changes.label ?? schedule.label).trim() };
  const edited = draft.time !== schedule.time || draft.label !== schedule.label
    || draft.soundId !== schedule.soundId || draft.enabled !== schedule.enabled;
  const canSubmit = Boolean(draft.time && (isNew || edited) && !saving);
  const selectedSound = sounds.find((sound) => sound.id === draft.soundId)
    ?? BUILT_IN_SOUNDS.find((sound) => sound.id === draft.soundId);
  const edit = (patch: Partial<ChimeSchedule>) => {
    setSaveError('');
    setChanges((current) => ({ ...current, ...patch }));
  };

  const save = async () => {
    if (!canSubmit) return;
    setSaving(true);
    try {
      const patch = { ...changes };
      if (changes.label !== undefined) patch.label = draft.label;
      const error = await onSave(draft, patch);
      if (error) setSaveError(error);
      else setChanges((current) => current === changes ? {} : current);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className={isNew ? 'schedule-editor schedule-card' : 'schedule-editor'} data-id={schedule.id} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <fieldset className="schedule-main" disabled={saving}>
        <div className="time-control">
          <label className="control-label" htmlFor={`time-${schedule.id}`}>時刻</label>
          <div className="time-field">
            <input className="time-input" id={`time-${schedule.id}`} type="time" value={draft.time} required autoFocus
              aria-label="チャイムを鳴らす時刻" onChange={(event) => edit({ time: event.currentTarget.value })} />
          </div>
        </div>
        <div className="label-control">
          <label className="control-label" htmlFor={`label-${schedule.id}`}>表示ラベル</label>
          <input className="label-input" id={`label-${schedule.id}`} type="text" value={changes.label ?? schedule.label} maxLength={48} placeholder="例：昼休憩スタート" aria-label="この時刻に表示するラベル" onChange={(event) => edit({ label: event.currentTarget.value })} />
        </div>
        <div className="sound-control">
          <label className="control-label" htmlFor={`sound-${schedule.id}`}>音源</label>
          <select className="sound-select" id={`sound-${schedule.id}`} value={draft.soundId || ''} aria-label="この時刻に再生する音源" onChange={(event) => edit({ soundId: event.currentTarget.value })}>
            <option value="">標準チャイム</option>
            {sounds.length > 0 && (
              <optgroup label="追加した音源">
                {sounds.map((sound) => <option key={sound.id} value={sound.id}>{sound.name}</option>)}
              </optgroup>
            )}
          </select>
        </div>
      </fieldset>
      {saveError && <p className="schedule-save-error" role="alert">{saveError}</p>}
      <div className="schedule-save-actions">
        <label className="repeat-label">
          <input className="switch-input" type="checkbox" disabled={saving} checked={draft.enabled} aria-label="この時刻を有効にする" onChange={(event) => edit({ enabled: event.currentTarget.checked })} />
          <span className="switch" aria-hidden="true" />
          <span>毎日</span>
        </label>
        <button
          type="button"
          className="icon-button preview-icon"
          aria-label={draft.soundId ? '選択中の音源を試聴' : '標準チャイムを試聴'}
          title="試聴"
          disabled={Boolean(draft.soundId) && !selectedSound}
          onClick={() => draft.soundId ? selectedSound && onPreview(selectedSound) : onPreviewStandard()}
        >
          <Icon name="play" />
        </button>
        <button type="button" className="json-button" disabled={saving} onClick={onCancel}>キャンセル</button>
        <button type="submit" className="add-button" disabled={!canSubmit}>{isNew ? '追加' : '保存'}</button>
      </div>
    </form>
  );
}

export function ScheduleDialog({
  open,
  notice,
  focusSpeaker,
  schedules,
  sounds,
  loadError,
  settingsReady,
  onRetryLoad,
  onClose,
  createScheduleDraft,
  onAddSchedule,
  onUpdateSchedule,
  onDeleteSchedule,
  onPreviewSound,
  onPreviewStandardChime,
  onDeleteSound,
  onAddSoundFiles,
  onExport,
  onImport,
  speakerSync,
}: ScheduleDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const libraryInputRef = useRef<HTMLInputElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [newSchedule, setNewSchedule] = useState<ChimeSchedule | null>(null);
  const totalSoundBytes = sounds.reduce((total, sound) => total + sound.blob.size, 0);
  const usedSoundKilobytes = Math.ceil(totalSoundBytes / 1024).toLocaleString('ja-JP');

  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = newSchedule ?? schedules.find(item => item.id === editingId);
  const [slotId, setSlotId] = useState<string|null>(null);
  const slotIndex = schedules.findIndex(s=>s.id===slotId);
  const slot = schedules[slotIndex];
  const end = schedules[slotIndex+1];
  const [selected, setSelected] = useState<Tab>('schedule');
  const tabs: Tab[] = ['schedule', 'library'];
  if (offlineSupported) tabs.push('offline');
  if (speakerSync) tabs.push('speaker');
  const active = tabs.includes(selected) ? selected : 'schedule';
  const detail = !!(open && active==='schedule' && slot && end && !editing);
  const savedScroll = useRef(0);
  const selectSlot = (id:string|null)=>{
    const list=document.getElementById('scheduleList');
    if(id && list)savedScroll.current=list.scrollTop;
    setSlotId(id);
  };
  useLayoutEffect(()=>{
    if(!open || editing || active!=='schedule')setSlotId(null);
  },[open,editing,active]);
  useLayoutEffect(()=>{
    if(detail && document.querySelector<HTMLElement>('.pane .back')?.offsetWidth)
      document.querySelector<HTMLElement>('.pane .back')?.focus({preventScroll:true});
    if(!detail && open && !editing){
      const list=document.getElementById('scheduleList');
      if(list)list.scrollTop=savedScroll.current;
    }
  },[detail,open,editing]);
  const stopEditing = () => {
    setNewSchedule(null);
    setEditingId(null);
  };

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!open) {
      if (dialog.open) dialog.close();
      return;
    }
    setSelected(focusSpeaker ? 'speaker' : 'schedule');
    if (!dialog.open) dialog.showModal();
  }, [open, focusSpeaker]);

  useLayoutEffect(() => {
    if (!open) return;
    const panel = document.getElementById('panel-' + active);
    if (panel) panel.scrollTop = 0;
    if (focusSpeaker && active === 'speaker' && document.activeElement?.getAttribute('role') !== 'tab') {
      document.getElementById('speakerSyncHeading')?.focus({ preventScroll: true });
    }
  }, [open, active, focusSpeaker]);

  useLayoutEffect(() => {
    if (editing) document.getElementById('panel-schedule')?.scrollTo(0, 0);
    else if (editingId) setEditingId(null);
  }, [editing?.id, editingId]);

  const handleDialogClose = () => {
    if (open) onClose();
  };

  const handleAddSounds = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    onAddSoundFiles(files);
    event.currentTarget.value = '';
  };

  const handleImport = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    if (file) onImport(file);
    event.currentTarget.value = '';
  };

  return (
    <dialog data-detail={detail} ref={dialogRef} className="schedule-dialog" id="scheduleDialog" aria-labelledby="scheduleHeading" onClose={handleDialogClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="dialog-header">
        <div><h2 id="scheduleHeading">チャイム設定</h2></div>
        <button type="button" className="dialog-close" id="closeSchedule" aria-label="閉じる" title="閉じる" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="settings-tabs" role="tablist" aria-label="設定項目">
        {tabs.map((tab, index) => (
          <button type="button" key={tab} role="tab" id={`tab-${tab}`} aria-controls={`panel-${tab}`}
            aria-selected={active === tab} tabIndex={active === tab ? 0 : -1} onClick={() => setSelected(tab)}
            onKeyDown={event => {
              const keys: Record<string, number> = {
                ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
                Home: 0, End: tabs.length - 1,
              };
              if (!Object.hasOwn(keys, event.key)) return;
              event.preventDefault();
              const next = tabs[keys[event.key]];
              setSelected(next);
              document.getElementById('tab-' + next)?.focus();
            }}>{tabLabels[tab]}</button>
        ))}
      </div>
      <section className="schedule-settings" role="tabpanel" id="panel-schedule" aria-labelledby="tab-schedule" hidden={active !== 'schedule'}>
        <div className="settings-section-heading schedule-settings-heading">
          <h3 id="scheduleListHeading">登録時刻 <small>{schedules.length}件</small></h3>
          <div className="schedule-tools">
            <input ref={importInputRef} className="file-input" id="importSettingsInput" type="file" accept="application/json,.json" aria-label="JSON設定ファイルを読み込む" onChange={handleImport} />
            <button type="button" className="json-button" id="importSettings" disabled={Boolean(editing)} onClick={() => importInputRef.current?.click()}><Icon name="import" />インポート</button>
            <button type="button" className="json-button" id="exportSettings" disabled={!settingsReady} onClick={onExport}><Icon name="export" />エクスポート</button>
          </div>
          <button type="button" className="add-button" id="addSchedule" disabled={Boolean(editing) || !settingsReady}
            onClick={() => setNewSchedule(createScheduleDraft())}><Icon name="plus" />時刻を追加</button>
        </div>
        <div className={editing ? "split editing":detail ? "split selected":"split"}>
        <div className="schedule-list" id="scheduleList">
          {editing && (
            <ScheduleEditor key={editing.id} schedule={editing} sounds={sounds} isNew={Boolean(newSchedule)}
              onSave={async (draft, changes) => {
                const error = newSchedule ? await onAddSchedule(draft) : await onUpdateSchedule(draft.id, changes);
                if (!error) stopEditing();
                return error;
              }}
              onCancel={stopEditing} onPreview={onPreviewSound} onPreviewStandard={onPreviewStandardChime} />
          )}
          {loadError ? (
            <div className="empty-state schedule-empty"><strong>設定を読み込めませんでした</strong><p>{loadError}</p><button type="button" className="json-button" onClick={onRetryLoad}>再試行</button></div>
          ) : !settingsReady ? (
            <div className="empty-state schedule-empty" role="status">設定を読み込んでいます。</div>
          ) : schedules.length === 0 && !newSchedule ? (
            <div className="empty-state schedule-empty">時刻はまだ登録されていません。上のボタンから追加できます。</div>
          ) : schedules.map((schedule,index) => {
            const sound = sounds.find(item => item.id === schedule.soundId) ?? BUILT_IN_SOUNDS.find(item => item.id === schedule.soundId);
            return (
              <div key={schedule.id}><div className="schedule-card schedule-row" data-id={schedule.id}>
                <button type="button" className="schedule-summary" disabled={Boolean(editing)}
                  onClick={() => setEditingId(schedule.id)}>
                  <time>{schedule.time}</time>
                  <span>{schedule.label || 'ラベル未設定'}
                    <small>{schedule.enabled ? '毎日' : '無効'} · <span>{sound?.name ?? '標準チャイム'}</span></small>
                  </span>
                </button>
                <button type="button" className="icon-button" aria-label={schedule.time + 'を試聴'} title="試聴"
                  onClick={() => sound ? onPreviewSound(sound) : onPreviewStandardChime()}><Icon name="play" /></button>
                <button type="button" className="icon-button delete-button" aria-label="この時刻を削除" title="削除"
                  disabled={Boolean(editing)} onClick={() => onDeleteSchedule(schedule.id)}><Icon name="trash" /></button>
              </div>
              {!editing && schedules[index+1] && <IntervalBand row={schedule} end={schedules[index+1]}
                selected={schedule===slot} onClick={()=>selectSlot(schedule===slot?null:schedule.id)} />}
              </div>
            );
          })}
        </div>
        {detail && <IntervalEditor key={slot.id} row={slot} end={end}
          close={onClose} back={()=>selectSlot(null)} save={onUpdateSchedule}/>}
        </div>
      </section>
      <section className="library-section" role="tabpanel" id="panel-library" aria-labelledby="tab-library" hidden={active !== 'library'}>
        <div className="settings-section-heading">
          <div>
            <h3 id="libraryHeading">音源ライブラリ</h3>
            <p>追加音源の合計 {usedSoundKilobytes} / {MAX_CUSTOM_AUDIO_KILOBYTES.toLocaleString('ja-JP')} KB</p>
            {speakerSync?.active && <p>試聴は親機と接続中の子機で再生します。</p>}
          </div>
          <input ref={libraryInputRef} className="file-input" id="libraryFileInput" type="file" accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac" multiple aria-label="ライブラリに追加する音源" onChange={handleAddSounds} />
          <button type="button" className="add-button" id="addLibrarySound" disabled={!settingsReady} onClick={() => libraryInputRef.current?.click()}><Icon name="plus" />音源を追加</button>
        </div>
        <div className="sound-library-group">
          <h4 className="sound-library-heading">標準チャイム（合成音）</h4>
          <button className="add-button" onClick={onPreviewStandardChime}>標準チャイムを試聴</button>
          <div className="sound-list" id="builtInSoundList">
            {BUILT_IN_SOUNDS.map((sound) => <SoundRow key={sound.id} sound={sound} builtIn onPreview={onPreviewSound} />)}
          </div>
        </div>
        <div className="sound-library-group">
          <h4 className="sound-library-heading">追加した音源</h4>
          <div className="sound-list" id="soundList">
            {loadError ? (
              <div className="sound-empty">音源ライブラリを読み込めませんでした。</div>
            ) : !settingsReady ? null : sounds.length === 0 ? (
              <div className="sound-empty">追加した音源はまだありません。必要ならここから登録できます。</div>
            ) : sounds.map((sound) => (
              <SoundRow key={sound.id} sound={sound} onPreview={onPreviewSound} onDelete={onDeleteSound} />
            ))}
          </div>
        </div>
      </section>
      {offlineSupported && <div role="tabpanel" id="panel-offline" aria-labelledby="tab-offline" hidden={active !== 'offline'}>
        {open && <OfflineSettings />}
      </div>}
      {speakerSync && <div role="tabpanel" id="panel-speaker" aria-labelledby="tab-speaker" hidden={active !== 'speaker'}>
        {open && (import.meta.env.MODE === 'server' ? <SpeakerSettings {...speakerSync} /> :
          <section className="library-section">
            <h3 id="speakerSyncHeading" tabIndex={-1}>スピーカー連携</h3>
            <p>複数端末の同期には専用サーバーが必要です。</p>
            <a href="https://github.com/nanosize/music-chime-oss#speaker" target="_blank" rel="noopener noreferrer">サーバー版の使い方</a>
          </section>)}
      </div>}
      {open && notice}
      <a className="dialog-version" href="https://github.com/nanosize/music-chime-oss" target="_blank" rel="noopener noreferrer">ソースコード · AGPL-3.0</a>
    </dialog>
  );
}
