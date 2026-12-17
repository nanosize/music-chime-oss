ある教室で使っているものから自身で作成した部分を取り出してOSS化ライセンスはagpl3.0です

# 音楽チャイム

[ブラウザーで使う](https://nanosize.github.io/music-chime-oss/) · [Dockerイメージ](https://github.com/nanosize/music-chime-oss/pkgs/container/music-chime-oss) · [AGPL-3.0](LICENSE)

## Dockerで起動

```sh
docker run -d --name music-chime --restart unless-stopped -p 127.0.0.1:3000:3000 ghcr.io/nanosize/music-chime-oss:latest
```

[この端末で開く](http://localhost:3000/)

<a id="speaker"></a>
## マルチスピーカー

1. [compose.https.yaml](compose.https.yaml) と同じ場所に `certs/` を作り、各端末が信頼する証明書 `fullchain.pem` と秘密鍵 `privkey.pem` を入れます。
2. `docker compose -f compose.https.yaml up -d` で起動し、親機で `https://ホスト名:8443/` を開きます。
3. 「チャイム設定」→「スピーカー」で連携を有効にし、子機でQRコードを読み取ります。
