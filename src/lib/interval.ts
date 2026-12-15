import type { CSSProperties } from 'react';
import type { IntervalSettings } from '../types';

export const palette: Record<string,string>={'#467968':'セージ','#477cae':'ブルー','#8670ae':'ラベンダー','#bc7630':'アンバー','#c35e50':'コーラル','#a85378':'ローズ','#378385':'ティール'}
export const mins=(t:string)=>Number(t.slice(0,2))*60+Number(t.slice(3))
const pad=(n:number)=>String(n).padStart(2,'0')
export const clock=(n:number)=>pad(Math.floor(n/60))+':'+pad(n%60)

export function theme({color,mode=2}:IntervalSettings={}):CSSProperties & Record<string,string>{
  if(!color)return {'--tone':'#416b5b','--edge':'#416b5b','--dark':'#345849','--tint':'#e8efea',
    '--wash':'#fff','--track':'#d4e0d8','--arc':'#345849'}
  const rgb = color.slice(1).match(/../g)!.map(hex => parseInt(hex, 16));
  const mix = (base: number, weight: number) =>
    'rgb(' + rgb.map(channel => Math.round(channel * weight + base * (1 - weight))).join(',') + ')';
  const strength = palette[color.toLowerCase()] ? .87 : .58;
  const edge = mix(0, strength);

  // Start with the ring tone (or the background's source hue for background-only).
  // Darken only as needed for white labels, including very pale custom colors.
  let weight = mode === 0 ? 1 : strength;
  const luminance = () => rgb.reduce((sum, channel, i) => {
    const value = Math.round(channel * weight) / 255;
    const linear = value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
    return sum + linear * [.2126, .7152, .0722][i];
  }, 0);
  while (1.05 / (luminance() + .05) < 4.5) weight -= .02;
  return {
    '--button-ink': mix(0, weight), '--button-hover': mix(0, weight * .88),
    '--button-fill': mix(255, .20), '--button-line': mix(255, .34),
    '--tone': color, '--edge': edge, '--dark': mix(0, .5), '--tint': mix(255, .12),
    '--wash': mode === 1 ? 'white' : mix(255, .12),
    '--track': mode === 0 ? '#d4e0d8' : mix(255, .28),
    '--arc': mode === 0 ? '#345849' : edge,
  };
}

export function parseInterval(raw: unknown): IntervalSettings | undefined {
  if (raw == null) return undefined;
  const { color, mode } = raw as IntervalSettings;
  if (typeof raw !== 'object' || Array.isArray(raw)
    || (color != null && (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)))
    || (mode !== undefined && ![0,1,2].includes(mode))) throw new Error('時間帯の設定が正しくありません。');
  return {color,mode};
}
