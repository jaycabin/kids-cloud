#!/usr/bin/env python3
"""
scripts/ota-qemu-flight.py — 批次 2 OTA 远端 QEMU 实飞/诊断脚本（TCG 无 KVM 环境适配版）

背景：远端主机 8.213.238.8 有 qemu 7.2.22 + OVMF（无 /dev/kvm）。本脚本由 client-integration 编写并实际运行，
      用于在 QEMU 中启动 1.3.1 OTA 基线 → 注入测试设备 KIDS-CLOUD01 身份/CA/ota.pub → 真实拉取签名 manifest
      → 触发 ota.update。结果记录见 docs/27 §6（本轮被设备端 aud/Content-Type 缺陷阻塞，完整 sysupgrade 未到达）。

运行位置/前提（仓库外、仅测试；不提交任何密钥）：
  - 在远端主机上以 root 运行；需要：
      /tmp/ota-secret           KIDS-CLOUD01 设备 secret（0600；不写入任何产物）
      /tmp/ota-parent-pass      测试家长 parenttest 密码（0600，docs/25；仅用于父侧 cmd 触发）
      /tmp/ota-ca-root.pem      MQTT/API CA 根证书（ISRG Root X1；可由 scripts/export-ca-chain.sh 导出后取最后一张）
      /tmp/ota-test.pub         测试 OTA 公钥（= 镜像内 /etc/kids-remote/ota.pub）
      /etc/kids-remote/*.sh 等  来自 1.3.1 OTA 基线镜像（/tmp/fw-out-ota-base/...-squashfs-combined-efi.img.gz）
  - 需要 OVMF：/usr/share/OVMF/OVMF_{CODE,VARS}_4M.fd；QEMU user-net。
  - 说明：脚本里设备 secret 通过 /tmp 文件读取，串口回显用 stty -echo 并做脱敏；日志落 /tmp/ota-f3.redacted.log。
  - 本次运行受同机另一个 QEMU 与生产容器内存挤压影响（可用内存 ~190MB），MQTT 订阅确认 10s 超时；
    不代表真机行为。完整串联前需修复 docs/27 §6.4 的 aud/Content-Type 缺陷。

QEMU 启动参数、手工网络（停 netifd + br-lan 10.0.2.15 + 默认路由 + /etc/hosts）、sysupgrade 保留清单、MQTT
父侧 cmd 触发、ota.check/ota.update 兜底直调、重启后版本/配置校验等，均见脚本正文；路径/设备号按需替换。
"""
import subprocess, time, os, signal, sys, socket
IMG_GZ="/tmp/fw-out-ota-base/openwrt-24.10.5-x86-64-generic-squashfs-combined-efi.img.gz"
RAW="/tmp/ota-131-f3.img"; VARS="/tmp/ota-f3-vars.fd"; LOG="/tmp/ota-f3.log"
SECRET=open("/tmp/ota-secret").read().strip(); PPASS=open("/tmp/ota-parent-pass").read().strip()
CA=open("/tmp/ota-ca-root.pem").read(); PUB=open("/tmp/ota-test.pub").read()
API_IP=socket.gethostbyname("api.jaynb.com"); MQTT_IP=socket.gethostbyname("mqtt.jaynb.com")
def log(m): print(m, flush=True)
def readlog():
    try: return open(LOG,"rb").read().decode("utf-8","replace")
    except Exception: return ""
p=None
def net_script():
    return ("#!/bin/sh\n"
            "rm -f /etc/rc.d/S*network 2>/dev/null\n"
            "killall netifd 2>/dev/null\n"
            "ip link set eth0 up 2>/dev/null\n"
            "ip link add name br-lan type bridge 2>/dev/null\n"
            "ip link set eth0 master br-lan 2>/dev/null\n"
            "ip link set br-lan up 2>/dev/null\n"
            "ip addr replace 10.0.2.15/24 dev br-lan 2>/dev/null\n"
            "ip route replace default via 10.0.2.2 dev br-lan 2>/dev/null\n"
            "printf 'nameserver 10.0.2.3\\n' > /tmp/resolv.conf\n"
            "grep -q 'api.jaynb.com' /etc/hosts || printf '%s api.jaynb.com\\n%s mqtt.jaynb.com\\n' >> /etc/hosts\n"
            "exit 0\n") % (API_IP, MQTT_IP)
try:
    for f in [RAW]:
        try: os.remove(f)
        except OSError: pass
    subprocess.run(["sh","-c",f"gzip -dc {IMG_GZ} > {RAW}"], check=False)
    if os.path.getsize(RAW) < 50*1024*1024: log("RAW_TOO_SMALL"); sys.exit(2)
    subprocess.run(["cp","/usr/share/OVMF/OVMF_VARS_4M.fd",VARS], check=True)
    if os.path.exists(LOG): os.remove(LOG)
    cmd=["qemu-system-x86_64","-m","256","-smp","1","-machine","q35",
         "-drive","if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
         "-drive",f"if=pflash,format=raw,file={VARS}",
         "-drive",f"file={RAW},format=raw,if=virtio",
         "-netdev","user,id=n1","-device","virtio-net-pci,netdev=n1","-nographic"]
    p=subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=open(LOG,"wb"), stderr=subprocess.STDOUT, preexec_fn=os.setsid)
    def send(s):
        try: p.stdin.write(s.encode()); p.stdin.flush()
        except Exception as e: log("send_err=%s" % e)
    def wait_for(pat, timeout, start=0):
        t0=time.time()
        while time.time()-t0 < timeout:
            time.sleep(1.5)
            if pat in readlog()[start:]: return True
            if p.poll() is not None: return False
        return False
    def run(c, wait=3.0): send(c+"\n"); time.sleep(wait)
    def serial_write(path, content, mode=None):
        send("cat > %s <<'KIDSEOF'\n" % path)
        i=0
        while i < len(content):
            send(content[i:i+160]); i+=160; time.sleep(0.03)
        send("\nKIDSEOF\n"); time.sleep(1.5)
        if mode: send("chmod %s %s\n" % (mode,path)); time.sleep(0.6)
    # ---- boot 1 ----
    t0=time.time()
    if not wait_for("Please press Enter", 240): log("FIRST_BOOT_FAILED"); sys.exit(2)
    log("first_boot=OK elapsed=%.1f" % (time.time()-t0)); time.sleep(3); send("\n")
    if not wait_for("root@", 40, len(readlog())): send("\n"); time.sleep(3)
    time.sleep(1)
    serial_write("/tmp/netsetup.sh", net_script(), "755")
    run("sh /tmp/netsetup.sh; echo NET_RC=$?", 3)
    run("ping -c1 -W3 10.0.2.2 >/dev/null 2>&1 && echo GW_OK || echo GW_FAIL; ip -4 addr show br-lan | grep inet; ip route | head -2", 4)
    # ---- setup UCI (no network UCI; manual net) ----
    setup = """#!/bin/sh
uci set kids-remote.main.device_id='KIDS-CLOUD01'
uci set kids-remote.main.clientid='dev:KIDS-CLOUD01'
uci set kids-remote.main.username='dev:KIDS-CLOUD01'
uci set kids-remote.main.device_model='kids-x86-64'
uci set kids-remote.main.mqtt_host='mqtt.jaynb.com'
uci set kids-remote.main.mqtt_port='8883'
uci set kids-remote.main.ca_file='/etc/kids-remote/client-ca.crt'
uci set kids-remote.main.exam_api_base='https://api.jaynb.com'
uci set kids-remote.main.ota_enabled='1'
uci set kids-remote.main.ota_auto_install='0'
uci set kids-remote.main.ota_window_start='00:00'
uci set kids-remote.main.ota_window_end='23:59'
uci set kids-remote.main.ota_pubkey_file='/etc/kids-remote/ota.pub'
uci commit kids-remote
exit 0
"""
    serial_write("/tmp/ota-setup.sh", setup, "755")
    run("sh /tmp/ota-setup.sh; echo SETUP_RC=$?", 3)
    send("stty -echo 2>/dev/null\n"); time.sleep(0.6)
    send("uci set kids-remote.main.secret='%s'; uci commit kids-remote; stty echo 2>/dev/null\n" % SECRET); time.sleep(3)
    serial_write("/etc/kids-remote/client-ca.crt", CA, "644")
    serial_write("/etc/kids-remote/ota.pub", PUB, "644")
    serial_write("/tmp/ppass", PPASS + "\n", "600")
    sub = "#!/bin/sh\nmosquitto_sub -h mqtt.jaynb.com -p 8883 --cafile /etc/kids-remote/client-ca.crt -u 'usr:parenttest' -P \"$(cat /tmp/ppass)\" -i \"app:parenttest:st$(date +%s)\" -t 'kids/KIDS-CLOUD01/status' -C 1 -W 25\necho SUB_RC=$?\n"
    serial_write("/tmp/sub-status.sh", sub, "755")
    pub = "#!/bin/sh\nmosquitto_pub -h mqtt.jaynb.com -p 8883 --cafile /etc/kids-remote/client-ca.crt -u 'usr:parenttest' -P \"$(cat /tmp/ppass)\" -i \"app:parenttest:cmd$(date +%s)\" -t 'kids/KIDS-CLOUD01/cmd' -m \"$(cat /tmp/ota-cmd.json)\" -q 1\necho PUB_RC=$?\n"
    serial_write("/tmp/pub-cmd.sh", pub, "755")
    run("uclient-fetch -q -O /tmp/h https://api.jaynb.com/healthz; echo FETCH_RC=$?; head -c 80 /tmp/h; echo", 15)
    # keep list
    run("printf '%s\\n' '/etc/config/kids-remote' '/etc/kids-remote/client-ca.crt' '/etc/kids-remote/ota.pub' '/etc/kids-remote/ota/pending' >> /etc/sysupgrade.conf; tail -4 /etc/sysupgrade.conf", 2)
    run("cat /etc/kids-remote/version; uci get kids-remote.main.device_id; uci get kids-remote.main.device_model; uci get kids-remote.main.ota_window_start; uci get kids-remote.main.ota_window_end; echo CFG_OK", 3)
    # agent
    run("/etc/init.d/kids-remote restart 2>&1 | tail -1", 6)
    run("ps w | grep -E 'mosquitto_sub|agent.sh' | grep -v grep | head -3", 2)
    time.sleep(12)
    run("/tmp/sub-status.sh", 28)
    run("logread 2>/dev/null | tail -6", 2)
    # ota command json + publish
    ts=int(time.time()); cid="%016x" % (int(time.time()*1000) & 0xFFFFFFFFFFFFFFFF)
    payload='{"v":1,"id":"%s","ts":%d,"action":"ota.update","params":{"manifest_id":"1","version":"1.3.2"},"ttl":300}' % (cid, ts)
    serial_write("/tmp/ota-cmd.json", payload, "644")
    mark=len(readlog())
    run("/tmp/pub-cmd.sh", 8)
    log("cmd_published id=%s ts=%d" % (cid, ts))
    # watch for ota activity/reboot
    rebooted=False; t0=time.time()
    while time.time()-t0 < 150:
        time.sleep(5)
        d=readlog()[mark:]
        if ("Please press Enter" in d) or ("Linux version" in d) or ("Restarting system" in d):
            rebooted=True; break
    log("ota_phase1 reboot_seen=%s wait=%.1f" % (rebooted, time.time()-t0))
    if not rebooted:
        log("fallback=direct-action")
        run("ls -l /etc/kids-remote/ota 2>/dev/null; cat /etc/kids-remote/ota/pending 2>/dev/null; echo pre-end", 2)
        run("/usr/lib/kids-remote/actions.d/ota.check.sh; echo CHECK_RC=$?", 20)
        run("/usr/lib/kids-remote/actions.d/ota.update.sh --manifest-id 1 --version 1.3.2; echo UPDATE_RC=$?", 30)
        t0=time.time()
        while time.time()-t0 < 240:
            time.sleep(5)
            if "Please press Enter" in readlog()[mark:] or "Linux version" in readlog()[mark:] or "Restarting system" in readlog()[mark:]:
                rebooted=True; break
        log("fallback reboot_seen=%s wait=%.1f" % (rebooted, time.time()-t0))
    if not rebooted:
        run("logread 2>/dev/null | tail -25", 3)
        run("ls -l /etc/kids-remote/ota 2>/dev/null; cat /etc/kids-remote/ota/pending 2>/dev/null; echo state-end", 3)
        log("FLIGHT3_NO_REBOOT"); sys.exit(0)
    # ---- boot 2 ----
    time.sleep(5); send("\n"); time.sleep(5); send("\n")
    wait_for("root@", 120, max(0, len(readlog())-30000)); time.sleep(2)
    run("date -u; cat /etc/kids-remote/version; cat /etc/openwrt_release | grep DISTRIB_RELEASE", 3)
    run("uci get kids-remote.main.device_id 2>&1; uci get kids-remote.main.ota_enabled 2>&1; ls -l /etc/kids-remote/ota.pub /etc/kids-remote/client-ca.crt /etc/kids-remote/ota/pending 2>&1; cat /etc/kids-remote/ota/pending 2>/dev/null; echo pending-end", 3)
    serial_write("/tmp/netsetup.sh", net_script(), "755")
    run("sh /tmp/netsetup.sh; echo NET2_RC=$?", 3)
    run("ip -4 addr show br-lan | grep inet; ip route | head -2", 2)
    run("/etc/init.d/kids-remote restart 2>&1 | tail -1", 6)
    run("ps w | grep -E 'mosquitto_sub|agent.sh' | grep -v grep | head -3", 2)
    serial_write("/tmp/ppass", PPASS + "\n", "600")
    serial_write("/tmp/sub-status.sh", sub, "755")
    time.sleep(12)
    run("/tmp/sub-status.sh", 28)
    run("logread 2>/dev/null | tail -12", 3)
    log("FLIGHT3_DONE")
finally:
    try:
        if p is not None and p.poll() is None:
            os.killpg(os.getpgid(p.pid), signal.SIGTERM); time.sleep(2)
            if p.poll() is None: os.killpg(os.getpgid(p.pid), signal.SIGKILL)
    except Exception: pass
    data=readlog(); red=data.replace(SECRET,"***").replace(PPASS,"***")
    try:
        open("/tmp/ota-f3.redacted.log","w").write(red); open(LOG,"w").write(red)
    except Exception: pass
    log("=== LOG TAIL ==="); log(red[-9000:])
    for f in [RAW, VARS]:
        try: os.remove(f)
        except OSError: pass
