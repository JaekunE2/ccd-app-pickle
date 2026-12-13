# android-bridge — Pickle이 조작할 Android 기기 만들기 (연결 방법)

Pickle Link의 `/android/` 기능은 **android-bridge**라는 작은 HTTP 서버에 붙습니다. 이 브리지가
`adb`로 안드로이드 기기(에뮬레이터 또는 실제 폰)를 제어하고, 화면/탭/입력을 JSON API와 제어 페이지로
노출합니다. Pickle 서버는 로그인·비밀 주소 뒤에서 이 브리지로 리버스 프록시만 합니다.

> **이 폴더는 "스스로 새로 만드는 방법"입니다.** 특정 서버/기기에 묶여 있지 않습니다. 아래대로 자기
> 서버에 브리지를 띄우고, 자기 기기를 붙인 뒤, `override.json`에 그 주소를 등록하면 됩니다.

```
Pickle ──(로그인/비밀 주소)──▶ Pickle 서버  /android/<id>/…
                                   │  (선택) SOCKS5 로 브리지까지
                                   ▼
                      android-bridge (docker, 이 폴더)  ──adb──▶  안드로이드 기기
```

## 0. 준비물
- 브리지를 돌릴 리눅스 서버/PC 1대 (docker). Pickle 서버에서 이 브리지의 `host:port`에 닿을 수 있어야 함
  (같은 머신이면 `127.0.0.1`, 다른 머신이면 사설망 주소나 SOCKS 터널).
- 조작할 안드로이드: **에뮬레이터(옵션 A)** 또는 **실제 폰(옵션 B)**.

## 1. 브리지 이미지 빌드
```sh
cd android-bridge
docker build --network host -t android-bridge .     # --network host: apk 저장소 접근용
```

환경변수(컨테이너에 `-e`로 전달):

| 변수 | 기본값 | 설명 |
|---|---|---|
| `ADB_DEVICE` | `127.0.0.1:5555` | 붙을 adb 대상 (`IP:PORT` 또는 `emulator-5554`) |
| `BRIDGE_PORT` | `18096` | 브리지가 들을 포트 |
| `BRIDGE_HOST` | `127.0.0.1` | 바인드 주소 (외부 공개 시 `0.0.0.0` + 토큰/TLS 권장) |
| `BRIDGE_TOKEN_FILE` | (없음) | 파일 경로를 주면 Bearer/Basic/`?token=` 인증 요구 |
| `BRIDGE_TLS_CERT` / `BRIDGE_TLS_KEY` | (없음) | 둘 다 주면 HTTPS로 뜸 |

## 2A. 에뮬레이터 (Redroid) — Google Play 없음(APK 설치), 본인인증/무결성 앱은 막힐 수 있음
```sh
# binder 커널 모듈 필요(호스트에서 1회): sudo modprobe binder_linux  (배포판에 따라 binder/ashmem)
docker run -d --name redroid --privileged --restart unless-stopped \
  redroid/redroid:14.0.0_64only-latest \
  androidboot.redroid_width=720 androidboot.redroid_height=1440 androidboot.redroid_dpi=320 \
  androidboot.redroid_gpu_mode=guest androidboot.redroid_net_ndns=2 \
  androidboot.redroid_net_dns1=1.1.1.1 androidboot.redroid_net_dns2=8.8.8.8
# 브리지(에뮬레이터용)
docker run -d --name bridge-emu --network host --restart unless-stopped \
  -e BRIDGE_PORT=18096 -e ADB_DEVICE=127.0.0.1:5555 android-bridge
```

## 2B. 실제 폰 (Wi-Fi 무선 디버깅) — Play 스토어·구글 계정·카메라·본인인증 통과 가능
안드로이드 11 이상. 폰을 **브리지 서버와 같은 Wi-Fi**(예: 서버 핫스팟)에 둡니다.
```sh
# 1) adb 키를 볼륨에 영구 생성(재페어링 방지)
mkdir -p ~/phone-android
docker run --rm -e HOME=/root -v ~/phone-android:/root/.android --network host \
  android-bridge adb keygen /root/.android/adbkey
# 2) 폰: 개발자 옵션 → 무선 디버깅 켜기 → "기기 페어링(코드)" → IP:PORT 와 6자리 코드 확인
docker run --rm -e HOME=/root -v ~/phone-android:/root/.android --network host \
  android-bridge adb pair <폰IP>:<페어포트> <6자리코드>
# 3) 무선 디버깅 메인 화면의 "IP 주소 및 포트"로 연결 → 포트를 5555로 고정(이후 Wi-Fi 끊겨도 유지)
docker run --rm -e HOME=/root -v ~/phone-android:/root/.android --network host \
  android-bridge sh -c 'adb connect <폰IP>:<연결포트> && adb -s <폰IP>:<연결포트> tcpip 5555'
# 4) 브리지(폰용) — 고정 포트 5555, 페어링 키 볼륨 마운트
docker run -d --name bridge-phone --network host --restart unless-stopped \
  -e HOME=/root -v ~/phone-android:/root/.android \
  -e BRIDGE_PORT=18097 -e ADB_DEVICE=<폰IP>:5555 android-bridge
# (충전 중 화면 유지) adb -s <폰IP>:5555 shell svc power stayon true
```
끊김 방지: 폰 **개발자옵션 "화면 켜짐 유지" + 충전 + Wi-Fi "절전 중 켜기 항상"**. 폰 재부팅 시 tcpip가
풀리므로 3~4단계만 다시. 화면 잠금(PIN)이 있으면 Pickle엔 잠긴 화면만 보입니다 → 해제해 두세요.

## 3. Pickle에 등록 (두 기기 선택 가능)
Pickle 서버의 `override.json`(또는 config.json)의 `pickle.android`에 등록합니다. 여러 개를 넣으면
`/android/`에서 **기기 선택 화면**이 뜨고, 하나만 넣으면 바로 그 기기로 들어갑니다.
```json
"android": {
  "devices": [
    { "id": "phone", "label": "실제 폰",     "target": "127.0.0.1:18097", "socks": "127.0.0.1:2082" },
    { "id": "emu",   "label": "에뮬레이터", "target": "127.0.0.1:18096", "socks": "127.0.0.1:2082" }
  ],
  "default": "phone"
}
```
- `target` = Pickle 서버에서 본 브리지 주소. 같은 머신이면 `127.0.0.1:포트`.
- `socks` = (선택) 브리지가 다른 머신에 있을 때 거쳐갈 SOCKS5(CONNECT, 무인증). 없으면 빼세요.
- 단일 기기(구버전 호환): `"android": { "target": "127.0.0.1:18096", "socks": "..." }` 도 됩니다.

## 4. 접속
- 브라우저: `https://<Pickle 공개주소>/android/` (로그인 후) → 기기 선택 → 화면 클릭=탭, 끌기=스와이프
- 스크립트/Pickle: `…/android/<id>/api/info`, `…/api/screen.png`, `…/api/tap` 등. 기본 기기는 `…/android/api/…` 로도 됩니다.

## 웹페이지는 CDP로 한 번에 (토큰·속도 절약)
브라우저(Chrome)에 떠 있는 페이지는 스크린샷·스크롤 대신 Chrome DevTools로 **본문 전체를 한 번에** 읽고 조작합니다. 폰에서 크롬 원격 디버깅이 켜져 있으면(adb 연결 시 기본 노출) 추가 설정 없이 동작합니다.
- `GET …/api/web` → 현재 탭 `{url,title,text}` (`?links=1` 클릭가능 목록, `?max=N` 길이제한, `?match=주소일부` 탭선택)
- `GET …/api/web/tabs` → 열린 탭 목록
- `POST …/api/web/eval` `{"js":"… return 값"}` → 페이지에서 JS 실행
- `POST …/api/web/click` `{"selector":"CSS"}`|`{"text":"보이는 글자"}` · `…/api/web/fill` `{"selector","value"}` · `…/api/web/goto` `{"url"}`
- 브라우저 페이지 전용입니다. 네이티브 앱 화면은 기존 `ui`/`tap`/`screen.png` 그대로.

## 보안 메모
- 외부에 직접 공개하려면 `BRIDGE_TOKEN_FILE`(토큰) + `BRIDGE_TLS_*`(HTTPS)를 쓰고, 가능하면 Pickle 서버
  리버스 프록시 뒤(로그인 보호)에만 두세요. adb는 페어링 키가 있어야 붙으므로 키 파일을 안전히 보관하세요.
- 결제·송금·본인인증·계정 비밀번호 입력은 Pickle이 사용자에게 먼저 확인하도록 되어 있습니다.
