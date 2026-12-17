#!/bin/sh
# =============================================================================
# kids-remote · agent.sh — MQTT 主循环（docs/06 §3.2/§3.5/§3.6）
#
# 流程：
#   读 UCI → 连接前置检查（fail-closed）→ 发布 retained online →
#   启动 mosquitto_sub 长连接（精确订阅 kids/{id}/cmd，LWT=offline retain）→
#   逐行读 "topic payload" → 校验（ts/ttl/id/action/params）→ 去重 →
#   执行受控动作（互斥）→ 发布 cmd/result（0/1001-1006）。
#   断开后指数退避 + 抖动重连；认证失败用更长退避（避免触发 EMQX 锁定）。
#   SIGINT/SIGTERM：杀订阅进程、发布 retained offline、退出 0。
#
# 测试参数（生产不用）：
#   --once            只跑一次连接尝试、最多处理 1 条消息后退出
#   --max-attempts N  最多 N 次连接尝试后退出（退出码 3）
#   --max-messages N  最多处理 N 条消息后退出
#   --dry-run         只校验/打印，不执行动作、不发布
#
# 安全：禁止 eval / sh -c 拼接；动作以固定 argv 调用 actions.d/*；
#       日志不打印 secret；只订阅一条精确主题。
# =============================================================================

SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$SELF_DIR}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/lwt.sh"
. "$KIDS_LIB_DIR/mqtt.sh"
. "$KIDS_LIB_DIR/validate.sh"
. "$KIDS_LIB_DIR/state.sh"
. "$KIDS_LIB_DIR/result.sh"
. "$KIDS_LIB_DIR/pub_status.sh"

ONCE=0
MAX_ATTEMPTS=0
MAX_MESSAGES=0
KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
STOP=0
ATTEMPT=0
ATTEMPTS_DONE=0
MESSAGES_DONE=0
CLOCK_WARNED=0
LWT_CHECKED=0
CONN_PLANNED=0
CONN_DURATION=0
CONN_ERROR=0
SUB_FIFO=''

usage() {
	cat <<EOF
usage: agent.sh [options]

  --once              run one connection attempt and process at most one message
  --max-attempts N    stop after N connection attempts (exit 3), for tests
  --max-messages N    stop after N processed messages (exit 0), for tests
  --dry-run           validate/log only: no action execution, no MQTT publish
  -h, --help          show this help
EOF
}

parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
			--once) ONCE=1 ;;
			--max-attempts)
				shift
				MAX_ATTEMPTS=${1:-0}
				is_uint "$MAX_ATTEMPTS" || MAX_ATTEMPTS=0
				;;
			--max-messages)
				shift
				MAX_MESSAGES=${1:-0}
				is_uint "$MAX_MESSAGES" || MAX_MESSAGES=0
				;;
			--dry-run) KIDS_DRY_RUN=1 ;;
			-h | --help)
				usage
				exit 0
				;;
			*)
				printf 'unknown argument: %s\n' "$1" >&2
				usage >&2
				exit 2
				;;
		esac
		shift
	done
	export KIDS_DRY_RUN
}

# ---------------------------------------------------------------------------
# 动作分发（固定 case + 固定 argv；不 eval、不拼字符串）
# ---------------------------------------------------------------------------
run_action() {
	case "$V_ACTION" in
		quiz.enable) "$KIDS_ACTION_DIR/quiz.enable.sh" ;;
		quiz.disable) "$KIDS_ACTION_DIR/quiz.disable.sh" ;;
		quiz.unlock) "$KIDS_ACTION_DIR/quiz.unlock.sh" --minutes "$V_MINUTES" ;;
		quiz.policy.set)
			if [ -n "$V_MINUTES" ] && [ "$V_MINUTES" != 0 ]; then
				"$KIDS_ACTION_DIR/quiz.policy.set.sh" --mode "$V_MODE" --minutes "$V_MINUTES"
			else
				"$KIDS_ACTION_DIR/quiz.policy.set.sh" --mode "$V_MODE"
			fi
			;;
		quiz.extend) "$KIDS_ACTION_DIR/quiz.extend.sh" --minutes "$V_MINUTES" ;;
		quiz.grade.set)
			if [ -n "$V_MAC" ]; then
				"$KIDS_ACTION_DIR/quiz.grade.set.sh" --grade "$V_GRADE" --mac "$V_MAC"
			else
				"$KIDS_ACTION_DIR/quiz.grade.set.sh" --grade "$V_GRADE"
			fi
			;;
		net.block) "$KIDS_ACTION_DIR/net.block.sh" ;;
		net.allow)
			if [ -n "$V_MINUTES" ] && [ "$V_MINUTES" != 0 ]; then
				"$KIDS_ACTION_DIR/net.allow.sh" --minutes "$V_MINUTES"
			else
				"$KIDS_ACTION_DIR/net.allow.sh"
			fi
			;;
		net.whitelist.set) "$KIDS_ACTION_DIR/net.whitelist.set.sh" --cidr "$V_CIDR" ;;
		app.block) "$KIDS_ACTION_DIR/app.block.sh" --apps "$V_APPS" --minutes "${V_MINUTES:-0}" ;;
		app.allow) "$KIDS_ACTION_DIR/app.allow.sh" --apps "$V_APPS" ;;
		category.block) "$KIDS_ACTION_DIR/category.block.sh" --categories "$V_CATEGORIES" --minutes "${V_MINUTES:-0}" ;;
		category.allow) "$KIDS_ACTION_DIR/category.allow.sh" --categories "$V_CATEGORIES" ;;
		net.domain.block) "$KIDS_ACTION_DIR/net.domain.block.sh" --domain "$V_DOMAIN" --minutes "${V_MINUTES:-0}" ;;
		net.domain.allow) "$KIDS_ACTION_DIR/net.domain.allow.sh" --domain "$V_DOMAIN" ;;
		exam.begin) "$KIDS_ACTION_DIR/exam.begin.sh" --paper-id "$V_PAPER_ID" --duration-sec "$V_DURATION" --paper-token "$V_PAPER_TOKEN" ;;
		ota.update) "$KIDS_ACTION_DIR/ota.update.sh" --manifest-id "$V_MANIFEST_ID" --version "$V_VERSION" ;;
		device.reboot) "$KIDS_ACTION_DIR/device.reboot.sh" ;;
		config.resend) "$KIDS_ACTION_DIR/config.resend.sh" ;;
		ota.check) "$KIDS_ACTION_DIR/ota.check.sh" ;;
		*)
			log_err 'internal: action reached dispatcher without whitelist approval'
			return 1002
			;;
	esac
}

# ---------------------------------------------------------------------------
# 单条消息处理
# ---------------------------------------------------------------------------
process_line() { # "<topic> <payload>"
	_line=$1
	# N22：mosquitto_sub -d 的调试行会进入 stdout FIFO（Client ... / Subscribed ...），不是消息，静默忽略。
	case "$_line" in
		'Client '*|'Subscribed '*|'Unsubscribed '*)
			return 0
			;;
	esac
	case "$_line" in
		'')
			log_warn 'sub: empty line ignored'
			return 0
			;;
	esac
	case "$_line" in
		*' '*)
			_topic=${_line%% *}
			_payload=${_line#* }
			;;
		*)
			log_warn 'sub: line without payload separator ignored'
			return 0
			;;
	esac
	# 防御：出现通配符主题说明 ACL/配置缺陷（docs/06 踩坑 12），不处理
	case "$_topic" in
		*[+\#]* )
			log_err "security: wildcard topic received ($_topic), ignoring"
			return 0
			;;
	esac
	if [ "$_topic" != "$(kids_topic_cmd)" ]; then
		log_warn "sub: unexpected topic ignored: $_topic"
		return 0
	fi
	heartbeat_write

	# 到期先回 locked：避免 unlocked 过期后第一条指令仍按旧策略执行
	state_reconcile >/dev/null 2>&1 || true

	validate_payload "$_payload"
	_vrc=$?
	if [ "$_vrc" -ne 0 ]; then
		_rid=$V_ID
		[ -n "$_rid" ] || _rid=$(id_lenient "$_payload")
		if [ -n "$_rid" ]; then
			log_warn "cmd rejected id=$_rid code=$V_CODE msg=\"$V_MSG\""
			result_publish "$_rid" "$V_CODE"
		else
			log_warn "cmd rejected code=$V_CODE msg=\"$V_MSG\" (id not extractable: cannot ack, APP will time out)"
		fi
		return 0
	fi

	if [ "$V_DUP" = 1 ]; then
		log_info "duplicate cmd id=$V_ID -> replay cached result code=$V_DUP_CODE (no re-execution)"
		result_publish "$V_ID" "$V_DUP_CODE"
		return 0
	fi

	log_info "cmd accepted id=$V_ID action=$V_ACTION ttl=$V_TTL"

	if [ "$KIDS_DRY_RUN" = 1 ]; then
		log_info "dry-run: action not executed id=$V_ID"
		result_publish "$V_ID" 0 "$(state_summary_json)"
		return 0
	fi

	if ! lock_acquire; then
		log_warn "action busy (another action running), id=$V_ID -> busy"
		# F24：busy 也落 dedupe；否则 QoS1 重投在锁释放后会被当作新指令执行
		dedupe_store "$V_ID" 1004 >/dev/null 2>&1 || true
		result_publish "$V_ID" 1004
		return 0
	fi
	run_action
	_arc=$?
	lock_release
	_code=$(exit_status_code "$_arc")

	case "$_code" in
		0)
			state_load >/dev/null 2>&1 || true
			result_publish "$V_ID" 0 "$(state_summary_json)"
			dedupe_store "$V_ID" 0
			;;
		1001 | 1002 | 1003 | 1004 | 1005 | 1006)
			log_warn "action failed id=$V_ID code=$_code (shell rc=$_arc)"
			result_publish "$V_ID" "$_code"
			dedupe_store "$V_ID" "$_code"
			;;
		*)
			log_err "action failed unexpectedly id=$V_ID rc=$_arc"
			result_publish "$V_ID" 1005
			dedupe_store "$V_ID" 1005
			;;
	esac
	return 0
}

# ---------------------------------------------------------------------------
# 一次连接（先 online+可达性，再订阅；读循环阻塞直到断开/停止）
# ---------------------------------------------------------------------------
run_connection() {
	CONN_PLANNED=0
	CONN_DURATION=0
	CONN_ERROR=0
	# F02：先建立带 LWT 的订阅长连接，确认 CONNECT+SUBSCRIBE(SUBACK) 后才发 retained online。
	# 否则进程在 LWT 注册前崩溃会留下永久 online=true。
	_fifo="$KIDS_RUN_DIR/sub.fifo"
	_err="$KIDS_RUN_DIR/sub.err"
	SUB_FIFO=$_fifo
	rm -f "$_fifo" 2>/dev/null || true
	if ! mkfifo "$_fifo" 2>/dev/null; then
		log_err 'cannot create subscription fifo'
		return 1
	fi
	_start=$(now_epoch)
	mqtt_start_sub "$_fifo" "$_err" || {
		rm -f "$_fifo" 2>/dev/null
		return 1
	}
	_pid=$MQTT_SUB_PID

	# 打开读端（与子进程的写端配对），之后逐行读
	exec 3<"$_fifo" || {
		log_err 'cannot open subscription fifo for reading'
		mqtt_stop_sub
		wait "$_pid" 2>/dev/null || true
		mqtt_wait_err_gate
		rm -f "$_fifo" 2>/dev/null
		return 1
	}

	# 等待 SUBACK：确认订阅和 LWT 已注册到 broker 后，才允许发布 retained online
	mqtt_wait_sub_ready "$_pid" "$_err"
	_rdy=$?
	if [ "$_rdy" -ne 0 ]; then
		mqtt_stop_sub
		wait "$_pid" 2>/dev/null
		_src=$?
		exec 3<&- 2>/dev/null || true
		mqtt_wait_err_gate
		rm -f "$_fifo" "${_err}.ready" 2>/dev/null || true
		CONN_DURATION=$(($(now_epoch) - _start))
		[ "$CONN_DURATION" -lt 0 ] && CONN_DURATION=0
		if [ "$_rdy" -eq 2 ]; then
			_src=27
			log_warn "subscription not confirmed within ${MQTT_SUB_READY_TIMEOUT:-10}s (LWT may not be registered); online not published"
		else
			[ "$_src" -ne 0 ] || _src=1
		fi
		mqtt_classify_failure "$_src" "$_err"
		CONN_ERROR=$_src
		log_warn "subscription failed before online publish (rc=$_src kind=$MQTT_FAIL_KIND)"
		SUB_FIFO=''
		MQTT_SUB_PID=''
		return "$_src"
	fi

	heartbeat_write
	log_info "subscribed: $(kids_topic_cmd) (clientid=$MQTT_CLIENTID keepalive=${KEEPALIVE}s)"

	# F01：retained online 的 rc 必须在发事件前保存（event_emit 会覆盖 $?）；发布失败即失败重试
	status_publish 1
	_pub_rc=$?
	if [ "$_pub_rc" -ne 0 ]; then
		mqtt_classify_failure "$_pub_rc" ''
		CONN_ERROR=$_pub_rc
		log_warn "online publish failed (rc=$_pub_rc kind=$MQTT_FAIL_KIND)"
		mqtt_stop_sub
		wait "$_pid" 2>/dev/null || true
		exec 3<&- 2>/dev/null || true
		mqtt_wait_err_gate
		rm -f "$_fifo" "${_err}.ready" 2>/dev/null || true
		CONN_DURATION=$(($(now_epoch) - _start))
		[ "$CONN_DURATION" -lt 0 ] && CONN_DURATION=0
		SUB_FIFO=''
		MQTT_SUB_PID=''
		return "$_pub_rc"
	fi
	[ -r "$KIDS_LIB_DIR/event.sh" ] && event_emit device.online low '{}' device.online >/dev/null 2>&1 || true

	_processed=0
	while IFS= read -r _line <&3; do
		[ "$STOP" = 1 ] && break
		process_line "$_line"
		_processed=$((_processed + 1))
		MESSAGES_DONE=$((MESSAGES_DONE + 1))
		heartbeat_write
		if [ "$ONCE" = 1 ]; then
			CONN_PLANNED=1
			break
		fi
		if [ "$MAX_MESSAGES" -gt 0 ] && [ "$MESSAGES_DONE" -ge "$MAX_MESSAGES" ]; then
			CONN_PLANNED=1
			break
		fi
	done
	exec 3<&- 2>/dev/null || true

	# 3) 收尾：停子进程并取退出码
	mqtt_stop_sub
	wait "$_pid" 2>/dev/null
	_rc=$?
	mqtt_wait_err_gate
	CONN_ERROR=$_rc
	CONN_DURATION=$(($(now_epoch) - _start))
	[ "$CONN_DURATION" -lt 0 ] && CONN_DURATION=0
	rm -f "$_fifo" "${_err}.ready" 2>/dev/null || true
	SUB_FIFO=''
	MQTT_SUB_PID=''

	if [ "$STOP" = 1 ]; then
		return 130
	fi
	if [ "$CONN_PLANNED" = 1 ]; then
		return 0
	fi
	mqtt_classify_failure "$_rc" "$_err"
	if [ "$CONN_DURATION" -lt 60 ]; then
		log_warn "subscription ended quickly (${CONN_DURATION}s): check exact topic/ACL (deny_action=disconnect) and keepalive"
	fi
	return "$_rc"
}

# ---------------------------------------------------------------------------
# 主循环
# ---------------------------------------------------------------------------
on_signal() {
	STOP=1
	log_info 'signal received: shutting down gracefully'
	mqtt_stop_sub
}

cleanup() {
	mqtt_stop_sub
	lock_release
}

main() {
	parse_args "$@"
	export KIDS_RUN_DIR KIDS_STATE_DIR KIDS_LIB_DIR KIDS_ACTION_DIR KIDS_SHARE_DIR \
		KIDS_NFT_DIR KIDS_STATE_FILE KIDS_WHITELIST_FILE KIDS_CONFIG_FILE KIDS_DRY_RUN \
		MQTT_PUB_CLIENTID
	trap on_signal INT TERM HUP
	log_info "agent starting v$KIDS_VERSION (dry_run=$KIDS_DRY_RUN once=$ONCE)"

	_rc=1
	RC_LAST=1
	# --dry-run：从 stdin 读 "topic payload" 做校验/打印，不连 MQTT、不执行动作。
	if [ "$KIDS_DRY_RUN" = 1 ]; then
		config_load
		config_check >/dev/null 2>&1 || log_warn 'dry-run: config check failed (would not connect)'
		clock_check >/dev/null 2>&1 || log_warn 'dry-run: clock not synchronised'
		state_init >/dev/null 2>&1 || log_warn 'dry-run: state init failed'
		state_load
		while IFS= read -r _dry_line; do
			process_line "$_dry_line"
			[ "$ONCE" = 1 ] && break
			if [ "$MAX_MESSAGES" -gt 0 ] && [ "$MESSAGES_DONE" -ge "$MAX_MESSAGES" ]; then
				break
			fi
		done
		log_info 'dry-run finished'
		return 0
	fi

	while :; do
		[ "$STOP" = 1 ] && break

		config_load
		if ! config_check; then
			# 未 provision（无 secret/CA）不是瞬态故障：固定 60s 重试，避免日志/CPU 刷屏
			_delay=${CONFIG_RETRY_SECONDS:-60}
			[ "${BACKOFF_MAX:-60}" -gt "$_delay" ] && _delay=$BACKOFF_MAX
			log_warn "configuration not ready; retry in ${_delay}s"
			ATTEMPT=$((ATTEMPT + 1))
			ATTEMPTS_DONE=$((ATTEMPTS_DONE + 1))
			[ "$ONCE" = 1 ] && break
			if [ "$MAX_ATTEMPTS" -gt 0 ] && [ "$ATTEMPTS_DONE" -ge "$MAX_ATTEMPTS" ]; then
				break
			fi
			sleep "$_delay"
			continue
		fi

		if [ "$LWT_CHECKED" = 0 ]; then
			# P2：启动时接线 LWT 能力自检（旧版/精简 mosquitto_sub 不支持 --will-* 时
			# agent 仍可运行，但异常断线不会有 offline LWT，必须显式告警并写进 README）。
			if ! lwt_check_support; then
				log_warn 'continuing without LWT: ungraceful disconnect may leave APP showing online (README §12)'
			fi
			LWT_CHECKED=1
		fi

		if [ "$CLOCK_WARNED" = 0 ]; then
			if ! clock_check; then
				log_warn 'system clock not synchronised (NTP): cmd ts check may reject valid commands; TLS may fail'
				clock_try_oneshot
			fi
			CLOCK_WARNED=1
		fi

		state_init || {
			log_err 'state init failed; retrying after backoff'
			sleep "$(backoff_delay "$ATTEMPT")"
			ATTEMPT=$((ATTEMPT + 1))
			ATTEMPTS_DONE=$((ATTEMPTS_DONE + 1))
			[ "$ONCE" = 1 ] && break
			continue
		}
		if ! state_reconcile; then
			# 无到期迁移：把持久化状态对应的策略落一次（重启/重连后 fail-closed 恢复）
			state_apply_current_policy || log_warn 'could not apply persisted nft policy'
		fi

		run_connection
		_rc=$?
		RC_LAST=$_rc
		ATTEMPTS_DONE=$((ATTEMPTS_DONE + 1))
		_rc=${_rc:-1}
		[ "$_rc" -eq 0 ] && ATTEMPT=0

		if [ "$STOP" = 1 ]; then
			break
		fi

		if [ "$_rc" -eq 0 ] && [ "$CONN_PLANNED" = 1 ]; then
			# 测试/受控退出路径
			break
		fi

		# 失败分类与退避
		if [ "$MQTT_FAIL_KIND" = 'auth' ]; then
			_delay=$(auth_backoff_delay "$ATTEMPT")
			log_err "authentication/authorisation rejected (rc=$_rc): check device secret/ACL; retry in ${_delay}s (long backoff avoids EMQX lockout, docs/06 §3.9)"
			ATTEMPT=$((ATTEMPT + 1))
		elif [ "$CONN_DURATION" -ge 60 ]; then
			ATTEMPT=0
			_delay=$(backoff_delay "$ATTEMPT")
			log_warn "connection lost after ${CONN_DURATION}s; reconnecting in ${_delay}s"
			ATTEMPT=1
		else
			_delay=$(backoff_delay "$ATTEMPT")
			log_warn "connection failed (rc=$_rc kind=${MQTT_FAIL_KIND:-other} after ${CONN_DURATION}s); reconnect #$((ATTEMPT + 1)) in ${_delay}s"
			ATTEMPT=$((ATTEMPT + 1))
		fi
		# 失败后尽力把 retained 状态置 offline（若 broker 仍不可达则无副作用）
		status_publish 0 >/dev/null 2>&1 || true
		[ -r "$KIDS_LIB_DIR/event.sh" ] && event_emit device.offline low '{}' device.offline >/dev/null 2>&1 || true

		if [ "$ONCE" = 1 ]; then
			break
		fi
		if [ "$MAX_ATTEMPTS" -gt 0 ] && [ "$ATTEMPTS_DONE" -ge "$MAX_ATTEMPTS" ]; then
			log_info "reached max attempts ($MAX_ATTEMPTS), exiting"
			break
		fi
		sleep "$_delay"
	done

	# 优雅退出：清订阅、发 retained offline（LWT 只在异常断开时触发）
	cleanup
	if [ "${KIDS_DRY_RUN:-0}" != 1 ]; then
		config_load
		config_check >/dev/null 2>&1 && status_publish 0 >/dev/null 2>&1 || true
	fi
	log_info 'agent stopped'

	if [ "$ONCE" = 1 ] && [ "$RC_LAST" -ne 0 ]; then
		return 1
	fi
	if [ "$MAX_ATTEMPTS" -gt 0 ] && [ "$ATTEMPTS_DONE" -ge "$MAX_ATTEMPTS" ] && [ "$RC_LAST" -ne 0 ]; then
		return 3
	fi
	return 0
}

main "$@"
exit $?
