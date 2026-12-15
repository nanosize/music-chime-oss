import {useRef,useState} from 'react'
import type {ChimeSchedule,IntervalSettings} from '../types'
import {clock,mins,palette,theme} from '../lib/interval'
import {Icon} from './Icon'
export function IntervalBand({row,end,selected,onClick}:{row:ChimeSchedule;end:ChimeSchedule;selected:boolean;onClick:()=>void}){
  return <div className="gap">
        <span className="duration">{mins(end.time)-mins(row.time)}分</span>
        <button className="band" style={theme(row.interval)} aria-expanded={selected}
          aria-label={row.time+'から'+end.time+' '+'テーマカラー'+(selected?'の設定を閉じる':'の設定を開く')} onClick={onClick}>
          <span>テーマカラー</span><i/>
        </button>
      </div>
}

export function IntervalEditor({row,end,back,close,save,}:{
  row:ChimeSchedule;end:ChimeSchedule;back:()=>void;close:()=>void
  save:(id:string,patch:Partial<ChimeSchedule>)=>Promise<string|null>
}){
  const [draft,setDraft]=useState<IntervalSettings>({})
  const [big,setBig]=useState(false)
  const [error,setError]=useState('')
  const latest=useRef(0)
  const slot={...row,...row.interval,...draft}
  function change(values:IntervalSettings){
    setDraft(previous=>({...previous,...values}))
    const id=++latest.current
    void save(row.id,{interval:values}).then(message=>{
      if(id!==latest.current)return
      setError(message??'')
      setDraft({})
    })
  }
  const title=slot.time+' – '+end.time
  return <aside key={slot.id} className="pane" style={theme(slot)}>
    <div className="line interval-nav">
      <button className="back" onClick={()=>back()}>一覧</button>
      <h3>{title}</h3>
      <button className="close-settings" onClick={close} aria-label="設定を閉じる"><Icon name="close"/></button>
      <button className="dismiss" aria-label="時間帯の編集を閉じる" onClick={()=>back()}><Icon name="close"/></button>
    </div>
    <div className={big?"mini enlarged":"mini"}>
      <button onClick={()=>setBig(!big)} aria-label="プレビューを拡大・縮小">
        <svg viewBox="0 0 100 100">
          <circle cx="50" cy="50" r="47"/>
          <circle cx="50" cy="50" r="47" stroke="var(--arc)" strokeDasharray="221.5 296" transform="rotate(-90 50 50)" strokeLinecap="round"/>
          <text x="50" y="34" fontSize="6">{slot.label.length>11?slot.label.slice(0,10)+"…":slot.label}</text>
          <text x="50" y="61" fontSize="27" letterSpacing="-1">{clock((mins(end.time)-mins(slot.time))*45)}</text>
        </svg>
      </button>
    </div>
    <div className="options">{error&&<p role="alert">{error}</p>}
    <div className="line color-heading"><strong>テーマカラー</strong>
      {slot.color?<button onClick={()=>change({color:null,mode:2})}>標準に戻す</button>:<small>標準</small>}
    </div>
    <div className="palette">
      {Object.entries(palette).map(([c,name])=><button key={c} style={{'--tone':c} as React.CSSProperties} aria-label={name} aria-pressed={slot.color===c} onClick={()=>change({color:c})}><i>{slot.color===c?'✓':''}</i></button>)}
      <label className={'custom '+(slot.color&&!palette[slot.color]?'active':'')}><i>{!slot.color||palette[slot.color]?'+':'✓'}</i>
        <input type="color" aria-label="好きな色" value={slot.color||'#416b5b'} onChange={e=>change({color:e.target.value})}/>
      </label>
    </div>
    {slot.color&&<details><summary>色をつける場所</summary><div className="switches">
      {['背景','リング','両方'].map((s,n)=><button key={s} aria-pressed={(slot.mode??2)===n} onClick={()=>change({mode:n})}>{s}</button>)}
    </div></details>}
    </div>
  </aside>
}
