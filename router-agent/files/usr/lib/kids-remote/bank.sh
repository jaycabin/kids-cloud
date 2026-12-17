#!/bin/sh
# 题库运行时工具：统计 / 校验 / 导入 / 导出（供 cgi-bin/admin 调用）
# 依赖：jsonfilter、awk、sort、wc。

BANK_DIR=${KIDS_BANK_DIR:-/etc/kids-remote/banks}
BANK_MAX_BYTES=${KIDS_BANK_MAX_BYTES:-65536}
BANK_MAX_QUESTIONS=${KIDS_BANK_MAX_QUESTIONS:-500}

bank_grade_ok() {
	case "${1:-}" in
		g1|g2|g3|g4|g5|g6|g7|g8|g9|g10|g11|g12|guest) return 0 ;;
		*) return 1 ;;
	esac
}

bank_file() { # grade -> path
	printf '%s/questions.%s.json' "$BANK_DIR" "$1"
}

bank_count() { # grade
	_f=$(bank_file "$1")
	[ -f "$_f" ] || { printf '0'; return 0; }
	jsonfilter -i "$_f" -e '@.questions[*].id' 2>/dev/null | wc -l | tr -d ' '
}

bank_bytes() { # grade
	_f=$(bank_file "$1")
	[ -f "$_f" ] && wc -c <"$_f" 2>/dev/null | tr -d ' ' || printf '0'
}

bank_type_counts() { # grade -> "m=..,c=..,s=..,l=..,x=.."
	_f=$(bank_file "$1")
	[ -f "$_f" ] || { printf 'm=0,c=0,s=0,l=0,x=0'; return 0; }
	jsonfilter -i "$_f" -e '@.questions[*].id' 2>/dev/null |
		sed 's/^g[0-9]*//' |
		awk '{
			c = substr($0,1,1)
			if (c != "m" && c != "c" && c != "s" && c != "l") c = "x"
			n[c]++
		} END {
			printf "m=%d,c=%d,s=%d,l=%d,x=%d", n["m"], n["c"], n["s"], n["l"], n["x"]
		}'
}

bank_stats_json() { # -> JSON fragment
	_total=0
	_arr=''
	for _g in g1 g2 g3 g4 g5 g6 g7 g8 g9 g10 g11 g12 guest; do
		_f=$(bank_file "$_g")
		[ -f "$_f" ] || continue
		_n=$(bank_count "$_g")
		_sz=$(bank_bytes "$_g")
		_tc=$(bank_type_counts "$_g")
		_total=$((_total + _n))
		[ -n "$_arr" ] && _arr="$_arr,"
		_arr="$_arr{\"grade\":\"$_g\",\"questions\":${_n:-0},\"bytes\":${_sz:-0},\"types\":{"
		_first=1
		for _kv in $(printf '%s' "$_tc" | tr ',' ' '); do
			_k=${_kv%%=*}; _v=${_kv#*=}
			[ "$_first" = 1 ] || _arr="$_arr,"
			_first=0
			_arr="$_arr\"$_k\":${_v:-0}"
		done
		_arr="$_arr}}"
	done
	printf '"total":%s,"banks":[%s],"customized":%s,"default_grade":"%s"' \
		"$_total" "$_arr" \
		"$(uci -q get kids-remote.main.quiz_bank_customized 2>/dev/null || echo 0)" \
		"$(uci -q get kids-remote.main.quiz_default_grade 2>/dev/null || echo g5)"
}

# 校验文件；成功返回 0 并设置 BANK_N；失败返回 1 并设置 BANK_ERR
bank_validate_file() {
	_f=$1
	BANK_N=0
	BANK_ERR=''
	[ -s "$_f" ] || { BANK_ERR='empty'; return 1; }
	_sz=$(wc -c <"$_f" 2>/dev/null | tr -d ' ')
	[ "${_sz:-0}" -le "$BANK_MAX_BYTES" ] || { BANK_ERR='bank_too_large'; return 1; }
	_ver=$(jsonfilter -i "$_f" -e '@.version' 2>/dev/null)
	[ "$_ver" = 1 ] || { BANK_ERR='bad_version'; return 1; }
	_ids=$(jsonfilter -i "$_f" -e '@.questions[*].id' 2>/dev/null)
	_n=$(printf '%s\n' "$_ids" | sed '/^$/d' | wc -l | tr -d ' ')
	[ "$_n" -ge 1 ] && [ "$_n" -le "$BANK_MAX_QUESTIONS" ] || { BANK_ERR='bad_question_count'; return 1; }
	# id 正则与唯一
	_bad=$(printf '%s\n' "$_ids" | awk 'NF && $0 !~ /^[a-z0-9]{1,16}$/ {print; exit}')
	[ -z "$_bad" ] || { BANK_ERR='bad_id'; return 1; }
	_dup=$(printf '%s\n' "$_ids" | sort | uniq -d | head -n1)
	[ -z "$_dup" ] || { BANK_ERR='duplicate_id'; return 1; }
	# text
	_texts=$(jsonfilter -i "$_f" -e '@.questions[*].text' 2>/dev/null)
	_tn=$(printf '%s\n' "$_texts" | sed '/^$/d' | wc -l | tr -d ' ')
	[ "$_tn" = "$_n" ] || { BANK_ERR='bad_text_count'; return 1; }
	printf '%s\n' "$_texts" | awk 'length($0)<1 || length($0)>200 {exit 1}' || { BANK_ERR='bad_text'; return 1; }
	# options：总数必须 4n，且每条 1..100
	_opts=$(jsonfilter -i "$_f" -e '@.questions[*].options[*]' 2>/dev/null)
	_on=$(printf '%s\n' "$_opts" | sed '/^$/d' | wc -l | tr -d ' ')
	[ "$_on" = $((_n * 4)) ] || { BANK_ERR='bad_options_count'; return 1; }
	printf '%s\n' "$_opts" | awk 'length($0)<1 || length($0)>100 {exit 1}' || { BANK_ERR='bad_option'; return 1; }
	printf '%s\n' "$_opts" | awk 'NF{n++; a[n%4]=$0; if(n%4==0){for(i=0;i<4;i++)for(j=i+1;j<4;j++)if(a[i]==a[j])exit 1}} END{if(n%4!=0)exit 1}' || { BANK_ERR='duplicate_option'; return 1; }
	# answer
	_ans=$(jsonfilter -i "$_f" -e '@.questions[*].answer' 2>/dev/null)
	_an=$(printf '%s\n' "$_ans" | sed '/^$/d' | wc -l | tr -d ' ')
	[ "$_an" = "$_n" ] || { BANK_ERR='bad_answer_count'; return 1; }
	printf '%s\n' "$_ans" | awk '$0!="A" && $0!="B" && $0!="C" && $0!="D" {exit 1}' || { BANK_ERR='bad_answer'; return 1; }
	BANK_N=$_n
	return 0
}

# 导入：grade file；成功输出统计 JSON 片段
bank_import_file() {
	_g=$1
	_tmp=$2
	bank_grade_ok "$_g" || { BANK_ERR='invalid_grade'; return 1; }
	bank_validate_file "$_tmp" || return 1
	bank_grade_ok "$_g" || { BANK_ERR='invalid_grade'; return 1; }
	mkdir -p "$BANK_DIR" 2>/dev/null
	_dst=$(bank_file "$_g")
	_tmp2="$_dst.tmp.$$"
	cp -f "$_tmp" "$_tmp2" 2>/dev/null || { BANK_ERR='write_failed'; return 1; }
	chmod 600 "$_tmp2" 2>/dev/null || true
	mv -f "$_tmp2" "$_dst" 2>/dev/null || { rm -f "$_tmp2"; BANK_ERR='write_failed'; return 1; }
	uci set kids-remote.main.quiz_bank_customized=1 2>/dev/null
	uci set kids-remote.main.quiz_allow_default_bank=0 2>/dev/null
	uci commit kids-remote 2>/dev/null || true
	return 0
}

# CSV -> 题库 JSON（列：question,optionA,optionB,optionC,optionD,answer[,id]；可选表头）
bank_csv_to_json() { # csv out grade
	_csv=$1; _out=$2; _grade=$3
	awk -v grade="$_grade" '
	function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); gsub(/\r/, "", s); gsub(/\t/, " ", s); return s }
	function parse(line, arr,   i,c,n,cur,inq,len) {
		n=0; cur=""; inq=0; len=length(line)
		for (i=1; i<=len; i++) {
			c = substr(line, i, 1)
			if (inq) {
				if (c == "\"") {
					if (substr(line, i+1, 1) == "\"") { cur = cur "\""; i++ } else inq=0
				} else cur = cur c
			} else if (c == "\"") {
				inq=1
			} else if (c == ",") {
				n++; arr[n]=cur; cur=""
			} else cur = cur c
		}
		if (inq) exit 3
		n++; arr[n]=cur
		return n
	}
	BEGIN { print "{\"version\":1,\"questions\":["; first=1; idx=0 }
	{
		line=$0; sub(/\r$/, "", line)
		if (line == "") next
		n = parse(line, f)
		if (NR == 1 && tolower(f[1]) == "question") { header=1; next }
		if (n < 6) exit 2
		idx++
		q=f[1]; oa=f[2]; ob=f[3]; oc=f[4]; od=f[5]; ans=toupper(f[6]); id=(n>=7 && f[7]!="") ? f[7] : (grade "q" sprintf("%04d", idx))
		if (first == 0) printf ","
		first=0
		printf "{\"id\":\"%s\",\"text\":\"%s\",\"options\":[\"%s\",\"%s\",\"%s\",\"%s\"],\"answer\":\"%s\"}", esc(id), esc(q), esc(oa), esc(ob), esc(oc), esc(od), esc(ans)
	}
	END { print "]}" }
	' "$_csv" >"$_out" 2>/dev/null || { rm -f "$_out"; return 1; }
	[ -s "$_out" ] || { rm -f "$_out"; return 1; }
	return 0
}
