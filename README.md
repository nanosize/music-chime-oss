# 音楽チャイム

[ブラウザーで開く](https://nanosize.github.io/music-chime-oss/) · [Dockerイメージ](https://github.com/nanosize/music-chime-oss/pkgs/container/music-chime-oss)

「チャイム設定」で時刻を追加し、音声を有効にしてページを開いたまま使います。標準チャイムはブラウザーで合成します。予定と追加した音源は端末に保存されます。

<a id="speaker"></a>
## Docker で起動

親機・子機の画面、時刻同期、WebSocket 中継が1つのイメージに入っています。Linux の amd64 と arm64 に対応します。

```sh
docker run -d --name music-chime --restart unless-stopped \
  -p 127.0.0.1:3000:3000 ghcr.io/nanosize/music-chime-oss:latest
```

[この端末で開く](http://localhost:3000/) · リポジトリを取得済みなら `docker compose up -d` でも起動できます。

### 複数端末で使う

1. 各端末が信頼するホスト名の証明書と秘密鍵を、[compose.https.yaml](compose.https.yaml) の隣の `certs/fullchain.pem` と `certs/privkey.pem` に置きます。コンテナの実行ユーザー（UID 1000）に読み取りを許可してください。
2. `docker compose -f compose.https.yaml up -d` を実行し、親機で `https://ホスト名:8443/` を開きます。信頼できるネットワーク内で利用してください。
3. 「チャイム設定」→「スピーカー」→「スピーカー連携を有効にする」を選びます。子機で招待QRコードを読み取り、音声出力を有効にします。「音源」タブで標準チャイムを試聴できます。

中継は既定で有効です。同一LANで端末同士を直接接続する場合は `SPEAKER_SYNC_RELAY=false` にします。子機は既定で最大10台です。サーバーを再起動すると再ペアリングが必要です。

## 開発

Node.js 24 で `npm ci` → `npm run dev`。サーバー版は `npm run build:server` → `npm start`。GitHub Pages 版は端末単体で動作します。

[AGPL-3.0-only](LICENSE) © 2026 nanosize
