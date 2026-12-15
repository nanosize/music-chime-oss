# 音楽チャイム

[ブラウザーで開く](https://nanosize.github.io/music-chime-oss/)

「チャイム設定」で時刻を追加し、音声を有効にしてページを開いたまま使います。標準チャイムはブラウザーで合成します。予定と追加した音源は端末に保存されます。

## 開発

Node.js 24 で `npm ci` → `npm run dev`。静的版は `npm run build` で生成し、main への push で GitHub Pages に公開します。

<a id="speaker"></a>
## スピーカー連携

複数端末の同期には `npm run build:server` → `npm start` を使います。各端末で同じ HTTPS サイトを開き、親機の設定から子機を招待します。GitHub Pages 版は端末単体で動作します。

[AGPL-3.0-only](LICENSE) © 2026 nanosize
