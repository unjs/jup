import { quote } from "./env-fastpath.ts";

/** Bash 4.2+ fingerprints use builtins only; older shells stay eager. */
export function bashFingerprintHook(command: string): string {
  const jup = command;
  return `
_jup_env_bash_fast_path() {
  (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 2) ))
}
_jup_env_epoch() {
  _JUP_ENV_EPOCH=
  _jup_env_bash_fast_path || return 1
  printf -v _JUP_ENV_EPOCH '%(%s)T' -1 2>/dev/null || return 1
  case \${_JUP_ENV_EPOCH} in ''|*[!0-9]*) return 1;; esac
}
_jup_env_decode() {
  printf -v "$1" '%b' "\${2//[%]/\\\\x}"
}
# A physical path and an unchanged PWD/OLDPWD, without realpath or a subshell.
_jup_env_safe_path() {
  local target=$1 directory=\${target%/*} logical=$PWD oldpwd=\${OLDPWD-} parent status=0
  [[ -n $directory ]] || directory=/
  while [[ ! -d $directory ]]; do
    [[ -L $directory ]] && return 1
    parent=\${directory%/*}
    [[ -n $parent ]] || parent=/
    [[ $parent != "$directory" ]] || return 1
    directory=$parent
  done
  builtin cd -P -- "$directory" >/dev/null 2>&1 || return 1
  [[ $PWD == "$directory" ]] || status=1
  if ! builtin cd -L -- "$logical" >/dev/null 2>&1; then
    OLDPWD=$oldpwd
    return 1
  fi
  OLDPWD=$oldpwd
  return $status
}
_jup_env_directory_signature() {
  local directory=$1 entry kind had_nullglob=0 had_dotglob=0 had_failglob=0 old_flags=$-
  local GLOBIGNORE=
  local -a entries
  shopt -q nullglob && had_nullglob=1
  shopt -q dotglob && had_dotglob=1
  shopt -q failglob && had_failglob=1
  set +f
  shopt -s nullglob
  shopt -u dotglob failglob
  entries=("$directory"/* "$directory"/.[!.]* "$directory"/..?*)
  (( had_nullglob )) && shopt -s nullglob || shopt -u nullglob
  (( had_dotglob )) && shopt -s dotglob
  (( had_failglob )) && shopt -s failglob
  [[ $old_flags != *f* ]] || set -f
  _JUP_ENV_REPLY=D:
  for entry in "\${entries[@]}"; do
    if [[ -L $entry ]]; then kind=L; elif [[ -d $entry ]]; then kind=D; else kind=F; fi
    _JUP_ENV_REPLY+="$kind\${#entry}:$entry;"
  done
}
_jup_env_signature() {
  local path=$1 data descriptor status
  _jup_env_safe_path "$path" || return 1
  if [[ $2 == N:* ]]; then
    [[ ! -e $path && ! -L $path ]] || return 1
    _JUP_ENV_REPLY=missing
    return 0
  fi
  [[ $2 == F:* && ! -L $path && -r $path ]] || return 1
  if [[ -d $path ]]; then
    [[ -x $path ]] || return 1
    _jup_env_directory_signature "$path"
    return
  fi
  [[ -f $path ]] || return 1
  local LC_ALL=C
  { exec {descriptor}<"$path"; } 2>/dev/null || return 1
  _JUP_ENV_REPLY=v:
  while :; do
    data=
    IFS= read -r -d '' -u "$descriptor" data
    status=$?
    if (( status == 0 )); then
      # A NUL frame records the exact bytes before it, including an empty chunk.
      _JUP_ENV_REPLY+="N\${#data}:$data"
    elif (( status == 1 )); then
      # EOF has a distinct frame, so text-only data and a trailing NUL differ.
      exec {descriptor}<&-
      _JUP_ENV_REPLY+="E\${#data}:$data"
      return 0
    else
      exec {descriptor}<&-
      return 1
    fi
  done
}
_jup_env_make_signature() {
  local path
  [[ $1 == [FN]:* ]] || return 1
  _jup_env_decode path "\${1:2}" || return 1
  [[ $path == /* ]] || return 1
  _jup_env_signature "$path" "$1"
}
_jup_env_collect() {
  typeset -ga _JUP_ENV_NOW
  typeset -gA _JUP_ENV_CANDIDATE_NOW
  _JUP_ENV_NOW=()
  _JUP_ENV_CANDIDATE_NOW=()
  local record path name directory parent kind
  for record in "\${_JUP_ENV_CACHE_DEPS[@]}"; do
    _jup_env_make_signature "$record" || return 1
    _JUP_ENV_NOW+=("$record|$_JUP_ENV_REPLY")
  done
  directory=$PWD
  _jup_env_safe_path "$directory" || return 1
  [[ ! -L $directory && $directory == /* && \${#_JUP_ENV_CACHE_CANDIDATES[@]} -gt 0 ]] || return 1
  if [[ $_JUP_ENV_CACHE_BOUNDARY != / ]]; then
    [[ $directory == "$_JUP_ENV_CACHE_BOUNDARY" || $directory == "$_JUP_ENV_CACHE_BOUNDARY"/* ]] || return 1
  fi
  while :; do
    for name in "\${_JUP_ENV_CACHE_CANDIDATES[@]}"; do
      case $name in ''|.|..|*/*) return 1;; esac
      path=\${directory%/}/$name
      if [[ -e $path || -L $path ]]; then kind=F:; else kind=N:; fi
      _jup_env_signature "$path" "$kind" || return 1
      _JUP_ENV_CANDIDATE_NOW["$path"]="$kind$_JUP_ENV_REPLY"
    done
    if [[ $_JUP_ENV_CACHE_BOUNDARY == / ]]; then
      [[ $directory == / ]] && break
    else
      [[ $directory == "$_JUP_ENV_CACHE_BOUNDARY" ]] && break
    fi
    parent=\${directory%/*}
    [[ -n $parent ]] || parent=/
    [[ $parent != "$directory" ]] || return 1
    directory=$parent
  done
}
_jup_env_settings_hit() {
  local name value
  for name in "\${!_JUP_ENV_REGISTERED_SETTINGS[@]}"; do
    if [[ \${_JUP_ENV_REGISTERED_SETTINGS["$name"]} == f: ]]; then
      declare -p "$name" >/dev/null 2>&1 && return 1
      continue
    fi
    if declare -p "$name" >/dev/null 2>&1; then
      value=\${!name}
      [[ \${_JUP_ENV_REGISTERED_SETTINGS["$name"]} == "v:$value" ]] || return 1
    else
      [[ \${_JUP_ENV_REGISTERED_SETTINGS["$name"]} == u: ]] || return 1
    fi
  done
  for name in \${!JUP_@} \${!COREPACK_@}; do
    case $name in
      _JUP_ENV_*) ;;
      JUP_*|COREPACK_*)
        [[ -n \${_JUP_ENV_REGISTERED_SETTINGS["$name"]+present} ]] || return 1
        ;;
    esac
  done
}
_jup_env_cache_hit() {
  local index name
  [[ \${_JUP_ENV_CACHE_JUP-} == "$_JUP_ENV_THIS_JUP" ]] || return 1
  [[ \${_JUP_ENV_CACHE_SIGNATURES_READY-} == 1 ]] || return 1
  [[ \${_JUP_ENV_CACHE_PATH-} == "$_JUP_ENV_APPLIED_PATH" ]] || return 1
  [[ \${_JUP_ENV_APPLIED_PATH-} == "$PATH" ]] || return 1
  _jup_env_settings_hit || return 1
  if [[ \${_JUP_ENV_CACHE_VALID_UNTIL-} != 0 ]]; then
    case \${_JUP_ENV_CACHE_VALID_UNTIL-} in ''|*[!0-9]*) return 1;; esac
    _jup_env_epoch || return 1
    (( _JUP_ENV_EPOCH > 0 && _JUP_ENV_EPOCH < _JUP_ENV_CACHE_VALID_UNTIL )) || return 1
  fi
  (( \${#_JUP_ENV_CACHE_SIGNATURES[@]} == \${#_JUP_ENV_NOW[@]} )) || return 1
  for ((index = 0; index < \${#_JUP_ENV_NOW[@]}; index++)); do
    [[ \${_JUP_ENV_CACHE_SIGNATURES[index]} == "\${_JUP_ENV_NOW[index]}" ]] || return 1
  done
  (( \${#_JUP_ENV_CACHE_CANDIDATE_SIGNATURES[@]} == \${#_JUP_ENV_CANDIDATE_NOW[@]} )) || return 1
  for name in "\${!_JUP_ENV_CANDIDATE_NOW[@]}"; do
    [[ -n \${_JUP_ENV_CACHE_CANDIDATE_SIGNATURES["$name"]+present} ]] || return 1
    [[ \${_JUP_ENV_CACHE_CANDIDATE_SIGNATURES["$name"]} == "\${_JUP_ENV_CANDIDATE_NOW["$name"]}" ]] || return 1
  done
}
_jup_env_same_fingerprint() {
  local index name
  (( \${#_JUP_ENV_BEFORE[@]} == \${#_JUP_ENV_NOW[@]} )) || return 1
  for ((index = 0; index < \${#_JUP_ENV_NOW[@]}; index++)); do
    [[ \${_JUP_ENV_BEFORE[index]} == "\${_JUP_ENV_NOW[index]}" ]] || return 1
  done
  (( \${#_JUP_ENV_BEFORE_CANDIDATES[@]} == \${#_JUP_ENV_CANDIDATE_NOW[@]} )) || return 1
  for name in "\${!_JUP_ENV_CANDIDATE_NOW[@]}"; do
    [[ -n \${_JUP_ENV_BEFORE_CANDIDATES["$name"]+present} ]] || return 1
    [[ \${_JUP_ENV_BEFORE_CANDIDATES["$name"]} == "\${_JUP_ENV_CANDIDATE_NOW["$name"]}" ]] || return 1
  done
}
# History is private shell state, not a second jup output format. %q makes every
# path, setting and opaque file fingerprint inert when this snapshot is restored.
_jup_env_save_scope() {
  typeset -gA _JUP_ENV_SCOPES _JUP_ENV_SCOPE_TICKS
  typeset -g _JUP_ENV_SCOPE_CLOCK=0
  local scope=$PWD state= item encoded name key oldest oldest_tick
  for name in _JUP_ENV_CACHE_ROOT _JUP_ENV_CACHE_BOUNDARY _JUP_ENV_CACHE_PATH _JUP_ENV_CACHE_JUP _JUP_ENV_CACHE_STORE _JUP_ENV_CACHE_VALID_UNTIL _JUP_ENV_APPLIED_PATH _JUP_ENV_CACHE_SIGNATURES_READY; do
    printf -v item '%s=%q\n' "$name" "\${!name-}"
    state+=$item
  done
  local -a values=()
  for name in _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_CANDIDATES _JUP_ENV_CACHE_SIGNATURES; do
    state+="typeset -ga $name=()"$'\n'
    item=
    case $name in
      _JUP_ENV_CACHE_DEPS) values=("\${_JUP_ENV_CACHE_DEPS[@]}");;
      _JUP_ENV_CACHE_CANDIDATES) values=("\${_JUP_ENV_CACHE_CANDIDATES[@]}");;
      *) values=("\${_JUP_ENV_CACHE_SIGNATURES[@]}");;
    esac
    for key in "\${values[@]}"; do
      printf -v encoded '%q ' "$key"
      item+=$encoded
    done
    state+="$name=(\${item% })"$'\n'
  done
  for name in _JUP_ENV_CACHE_CANDIDATE_SIGNATURES _JUP_ENV_REGISTERED_SETTINGS; do
    state+="typeset -gA $name=()"$'\n'
    if [[ $name == _JUP_ENV_CACHE_CANDIDATE_SIGNATURES ]]; then
      local -a keys=("\${!_JUP_ENV_CACHE_CANDIDATE_SIGNATURES[@]}")
      for key in "\${keys[@]}"; do
        printf -v item '=%q' "\${_JUP_ENV_CACHE_CANDIDATE_SIGNATURES["$key"]}"
        printf -v key '%q' "$key"
        state+="$name[$key]$item"$'\n'
      done
    else
      local -a settings=("\${!_JUP_ENV_REGISTERED_SETTINGS[@]}")
      for key in "\${settings[@]}"; do
        printf -v item '=%q' "\${_JUP_ENV_REGISTERED_SETTINGS["$key"]}"
        printf -v key '%q' "$key"
        state+="$name[$key]$item"$'\n'
      done
    fi
  done
  _JUP_ENV_SCOPES["$scope"]=$state
  (( ++_JUP_ENV_SCOPE_CLOCK ))
  _JUP_ENV_SCOPE_TICKS["$scope"]=$_JUP_ENV_SCOPE_CLOCK
  if (( \${#_JUP_ENV_SCOPES[@]} > 64 )); then
    for key in "\${!_JUP_ENV_SCOPES[@]}"; do
      if [[ -z \${oldest+present} || \${_JUP_ENV_SCOPE_TICKS["$key"]} -lt $oldest_tick ]]; then
        oldest=$key
        oldest_tick=\${_JUP_ENV_SCOPE_TICKS["$key"]}
      fi
    done
    unset '_JUP_ENV_SCOPES[$oldest]' '_JUP_ENV_SCOPE_TICKS[$oldest]'
  fi
}
_jup_env_restore_scope() {
  typeset -gA _JUP_ENV_SCOPES _JUP_ENV_SCOPE_TICKS
  [[ -n \${_JUP_ENV_SCOPES["$PWD"]+present} ]] || return 1
  local state=\${_JUP_ENV_SCOPES["$PWD"]}
  eval "$state" 2>/dev/null || { unset '_JUP_ENV_SCOPES[$PWD]'; return 1; }
  (( ++_JUP_ENV_SCOPE_CLOCK ))
  _JUP_ENV_SCOPE_TICKS["$PWD"]=$_JUP_ENV_SCOPE_CLOCK
}
_jup_env_clear_cache() {
  unset _JUP_ENV_CACHE_PATH _JUP_ENV_CACHE_JUP _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_ROOT
  unset _JUP_ENV_CACHE_SIGNATURES _JUP_ENV_CACHE_SIGNATURES_READY _JUP_ENV_CACHE_VALID_UNTIL _JUP_ENV_APPLIED_PATH
  unset _JUP_ENV_CACHE_STORE _JUP_ENV_CACHE_BOUNDARY _JUP_ENV_CACHE_CANDIDATES _JUP_ENV_CACHE_CANDIDATE_SIGNATURES _JUP_ENV_REGISTERED_SETTINGS
  unset _JUP_ENV_NOW _JUP_ENV_CANDIDATE_NOW
}
_jup_env() {
  local last=$? previous_path=$PATH output
  if ! _jup_env_bash_fast_path; then
    [[ $PWD == "\${_JUP_ENV_PWD-}" ]] && return $last
    _JUP_ENV_PWD=$PWD
    output="$(${jup} env --shell bash 2>/dev/null)" || return $last
    [[ -n $output ]] || return $last
    eval "$output" 2>/dev/null || { PATH=$previous_path; return $last; }
    return $last
  fi
  _jup_env_restore_scope
  local previous_root=\${_JUP_ENV_CACHE_ROOT-} name index before_ready=0
  local previous_ready=\${_JUP_ENV_CACHE_SIGNATURES_READY-}
  local -a previous_deps=("\${_JUP_ENV_CACHE_DEPS[@]}")
  typeset -ga _JUP_ENV_BEFORE
  typeset -gA _JUP_ENV_BEFORE_CANDIDATES
  _JUP_ENV_BEFORE=()
  _JUP_ENV_BEFORE_CANDIDATES=()
  if (( \${#_JUP_ENV_CACHE_DEPS[@]} > 0 )) && _jup_env_collect; then
    _JUP_ENV_BEFORE=("\${_JUP_ENV_NOW[@]}")
    for name in "\${!_JUP_ENV_CANDIDATE_NOW[@]}"; do
      _JUP_ENV_BEFORE_CANDIDATES["$name"]=\${_JUP_ENV_CANDIDATE_NOW["$name"]}
    done
    before_ready=1
    if _jup_env_cache_hit; then return $last; fi
  fi
  _jup_env_clear_cache
  output="$(${jup} env --hook --shell bash 2>/dev/null)" || { _jup_env_clear_cache; return $last; }
  [[ -n $output ]] || { _jup_env_clear_cache; return $last; }
  eval "$output" 2>/dev/null || { _jup_env_clear_cache; PATH=$previous_path; return $last; }
  _JUP_ENV_APPLIED_PATH=$PATH
  if (( \${#_JUP_ENV_CACHE_DEPS[@]} > 0 )) && [[ \${_JUP_ENV_CACHE_PATH-} == "$PATH" ]]; then
    _jup_env_collect || { _jup_env_clear_cache; return $last; }
    if [[ $previous_root != "\${_JUP_ENV_CACHE_ROOT-}" ]]; then
      before_ready=0
      typeset -gA _JUP_ENV_SCOPES _JUP_ENV_SCOPE_TICKS
      _JUP_ENV_SCOPES=()
      _JUP_ENV_SCOPE_TICKS=()
    fi
    if (( before_ready && \${#previous_deps[@]} == \${#_JUP_ENV_CACHE_DEPS[@]} )); then
      for ((index = 0; index < \${#previous_deps[@]}; index++)); do
        [[ \${previous_deps[index]} == "\${_JUP_ENV_CACHE_DEPS[index]}" ]] || { before_ready=0; break; }
      done
    else
      before_ready=0
    fi
    if (( before_ready )) && _jup_env_same_fingerprint; then
      _JUP_ENV_CACHE_SIGNATURES=("\${_JUP_ENV_NOW[@]}")
      typeset -gA _JUP_ENV_CACHE_CANDIDATE_SIGNATURES
      _JUP_ENV_CACHE_CANDIDATE_SIGNATURES=()
      for name in "\${!_JUP_ENV_CANDIDATE_NOW[@]}"; do
        _JUP_ENV_CACHE_CANDIDATE_SIGNATURES["$name"]=\${_JUP_ENV_CANDIDATE_NOW["$name"]}
      done
      _JUP_ENV_CACHE_SIGNATURES_READY=1
    else
      unset _JUP_ENV_CACHE_SIGNATURES _JUP_ENV_CACHE_SIGNATURES_READY
    fi
    # Keep an incomplete snapshot until its revisit can complete the proof.
    # Fully proved scopes are cheap to relearn after an actual dependency change.
    if [[ $previous_ready == 1 || \${_JUP_ENV_CACHE_SIGNATURES_READY-} == 1 || -z \${_JUP_ENV_SCOPES["$PWD"]+present} ]]; then
      _jup_env_save_scope
    fi
  else
    unset _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_SIGNATURES _JUP_ENV_CACHE_SIGNATURES_READY
  fi
  return $last
}
_JUP_ENV_THIS_JUP=${quote(command)}
_jup_env_prompt_command() {
  _jup_env
  return $?
}
_JUP_ENV_PWD=$PWD
case \${PROMPT_COMMAND-} in
  _jup_env|_jup_env_prompt_command|_jup_env_prompt_command$'\\n'*) ;;
  *) PROMPT_COMMAND=$'_jup_env_prompt_command\\n'\${PROMPT_COMMAND:+$PROMPT_COMMAND} ;;
esac
`;
}
