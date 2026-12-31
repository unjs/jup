/** The caller supplies the command already quoted for the requested dialect. */
import { quote } from "./env-fastpath.ts";
import { bashFingerprintHook } from "./env-hook-bash.ts";

export function fingerprintHook(shell: "zsh" | "bash", command: string): string {
  const jup = command;
  if (shell === "bash") return bashFingerprintHook(jup);
  return `
_jup_env_decode() {
  printf -v "$1" '%b' "\${2//[%]/\\x}"
}
_jup_env_signature() {
  local -A info
  _JUP_ENV_REPLY=
  if [[ $1 == N:* ]]; then
    [[ ! -e $2 && ! -L $2 ]] || return 1
    _JUP_ENV_REPLY=missing
    return 0
  fi
  [[ $1 == F:* && ! -L $2 ]] || return 1
  zmodload -F zsh/stat b:zstat 2>/dev/null || return 1
  zstat -H info -- "$2" 2>/dev/null || return 1
  _JUP_ENV_REPLY="$info[device]:$info[inode]:$info[mtime]:$info[ctime]:$info[size]:$info[mode]"
  (( info[ctime] > _JUP_ENV_LATEST_CTIME )) && _JUP_ENV_LATEST_CTIME=$info[ctime]
  return 0
}
_jup_env_make_signature() {
  local path
  [[ $1 == [FN]:* ]] || return 1
  _jup_env_decode path "\${1:2}" || return 1
  [[ $path == /* ]] || return 1
  _jup_env_signature "$1" "$path"
}
_jup_env_collect() {
  emulate -L zsh
  typeset -ga _JUP_ENV_NOW
  typeset -gA _JUP_ENV_CANDIDATE_NOW
  _JUP_ENV_NOW=()
  _JUP_ENV_CANDIDATE_NOW=()
  _JUP_ENV_LATEST_CTIME=0
  local record path name directory parent kind
  for record in "\${_JUP_ENV_CACHE_DEPS[@]}"; do
    _jup_env_make_signature "$record" || return 1
    _JUP_ENV_NOW+=("$_JUP_ENV_REPLY")
  done
  directory=\${PWD:A} || return 1
  [[ $directory == /* && \${#_JUP_ENV_CACHE_CANDIDATES[@]} -gt 0 ]] || return 1
  if [[ $_JUP_ENV_CACHE_BOUNDARY != / ]]; then
    [[ $directory == "$_JUP_ENV_CACHE_BOUNDARY" || $directory == "$_JUP_ENV_CACHE_BOUNDARY"/* ]] || return 1
  fi
  [[ $PWD == "\${PWD:A}" ]] || return 1
  while :; do
    for name in "\${_JUP_ENV_CACHE_CANDIDATES[@]}"; do
      case $name in ''|.|..|*/*) return 1;; esac
      path=\${directory%/}/$name
      if [[ -e $path || -L $path ]]; then kind=F:; else kind=N:; fi
      _jup_env_signature "$kind" "$path" || return 1
      # Full paths, rather than a directory-specific ordered list, let a
      # previously visited parent reuse its candidate evidence.
      _JUP_ENV_CANDIDATE_NOW[$path]="$kind$_JUP_ENV_REPLY"
    done
    if [[ $_JUP_ENV_CACHE_BOUNDARY == / ]]; then
      [[ $directory == / ]] && break
    else
      [[ $directory == "$_JUP_ENV_CACHE_BOUNDARY" ]] && break
    fi
    parent=\${directory%/*}
    [[ -n $parent ]] || parent=/
    [[ $parent == "$directory" ]] && return 1
    directory=$parent
  done
}
_jup_env_settings_hit() {
  emulate -L zsh
  zmodload zsh/parameter 2>/dev/null || return 1
  local name value
  for name in "\${(@k)_JUP_ENV_REGISTERED_SETTINGS[@]}"; do
    if [[ \${_JUP_ENV_REGISTERED_SETTINGS[$name]} == f: ]]; then
      (( \${(P)+name} )) && return 1
      continue
    fi
    if (( \${(P)+name} )); then
      value=\${(P)name}
      [[ \${_JUP_ENV_REGISTERED_SETTINGS[$name]} == "v:$value" ]] || return 1
    else
      [[ \${_JUP_ENV_REGISTERED_SETTINGS[$name]} == u: ]] || return 1
    fi
  done
  # A new prefixed variable was not a name when this hook was generated.
  for name in "\${(@k)parameters[@]}"; do
    case $name in
      _JUP_ENV_*) ;;
      JUP_*|COREPACK_*)
        [[ -n \${_JUP_ENV_REGISTERED_SETTINGS[$name]+present} ]] || return 1
        ;;
    esac
  done
}
_jup_env_cache_hit() {
  emulate -L zsh
  local IFS='|' name
  [[ \${_JUP_ENV_CACHE_JUP-} == "$_JUP_ENV_THIS_JUP" ]] || return 1
  [[ \${_JUP_ENV_CACHE_SIGNATURES_READY-} == 1 ]] || return 1
  [[ \${_JUP_ENV_CACHE_PATH-} == "$_JUP_ENV_APPLIED_PATH" ]] || return 1
  [[ \${_JUP_ENV_APPLIED_PATH-} == "$PATH" ]] || return 1
  _jup_env_settings_hit || return 1
  if [[ \${_JUP_ENV_CACHE_VALID_UNTIL-} != 0 ]]; then
    case \${_JUP_ENV_CACHE_VALID_UNTIL-} in
      ''|*[!0-9]*) return 1;;
    esac
    (( \${EPOCHSECONDS:-0} > 0 && \${EPOCHSECONDS:-0} < _JUP_ENV_CACHE_VALID_UNTIL )) || return 1
  fi
  [[ "\${_JUP_ENV_CACHE_SIGNATURES[*]-}" == "\${_JUP_ENV_NOW[*]-}" ]] || return 1
  for name in "\${(@k)_JUP_ENV_CANDIDATE_NOW[@]}"; do
    [[ \${_JUP_ENV_CACHE_CANDIDATE_SIGNATURES[$name]-} == "\${_JUP_ENV_CANDIDATE_NOW[$name]}" ]] || return 1
  done
}
_jup_env_clear_cache() {
  unset _JUP_ENV_CACHE_PATH _JUP_ENV_CACHE_JUP _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_ROOT
  unset _JUP_ENV_CACHE_SIGNATURES _JUP_ENV_CACHE_SIGNATURES_READY _JUP_ENV_CACHE_VALID_UNTIL _JUP_ENV_APPLIED_PATH
  unset _JUP_ENV_CACHE_STORE _JUP_ENV_CACHE_BOUNDARY _JUP_ENV_CACHE_CANDIDATES _JUP_ENV_CACHE_CANDIDATE_SIGNATURES _JUP_ENV_REGISTERED_SETTINGS
  unset _JUP_ENV_NOW _JUP_ENV_CANDIDATE_NOW
}
_jup_env() {
  local last=$? output started previous_path=$PATH
  emulate -L zsh
  local previous_root=\${_JUP_ENV_CACHE_ROOT-} name
  local -A learned_candidates
  learned_candidates=()
  if (( \${#_JUP_ENV_CACHE_CANDIDATE_SIGNATURES[@]} > 0 )); then
    learned_candidates=("\${(@kv)_JUP_ENV_CACHE_CANDIDATE_SIGNATURES[@]}")
  fi
  if (( \${#_JUP_ENV_CACHE_DEPS[@]} > 0 )) && _jup_env_collect && _jup_env_cache_hit; then return $last; fi
  started=\${EPOCHSECONDS:-0}
  _jup_env_clear_cache
  output="$(${jup} env --hook --shell zsh 2>/dev/null)" || { _jup_env_clear_cache; return $last; }
  [[ -n $output ]] || { _jup_env_clear_cache; return $last; }
  eval "$output" 2>/dev/null || { _jup_env_clear_cache; PATH=$previous_path; return $last; }
  _JUP_ENV_APPLIED_PATH=$PATH
  if (( started > 0 && \${#_JUP_ENV_CACHE_DEPS[@]} > 0 )) && [[ \${_JUP_ENV_CACHE_PATH-} == "$PATH" ]]; then
    _jup_env_collect || { _jup_env_clear_cache; return $last; }
    # A file touched during resolution is not a safe baseline. Waiting one
    # second is cheaper than caching a state jup may never have observed.
    if (( _JUP_ENV_LATEST_CTIME < started - 1 )); then
      _JUP_ENV_CACHE_SIGNATURES=("\${_JUP_ENV_NOW[@]}")
      typeset -gA _JUP_ENV_CACHE_CANDIDATE_SIGNATURES
      _JUP_ENV_CACHE_CANDIDATE_SIGNATURES=("\${(@kv)_JUP_ENV_CANDIDATE_NOW[@]}")
      # Reuse only previously visited candidates in the same project root.
      if [[ $previous_root == "$_JUP_ENV_CACHE_ROOT" ]]; then
        for name in "\${(@k)learned_candidates[@]}"; do
          [[ -n \${_JUP_ENV_CACHE_CANDIDATE_SIGNATURES[$name]+present} ]] ||
            _JUP_ENV_CACHE_CANDIDATE_SIGNATURES[$name]=$learned_candidates[$name]
        done
      fi
      _JUP_ENV_CACHE_SIGNATURES_READY=1
    else
      unset _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_SIGNATURES _JUP_ENV_CACHE_SIGNATURES_READY
    fi
  else
    unset _JUP_ENV_CACHE_DEPS _JUP_ENV_CACHE_SIGNATURES _JUP_ENV_CACHE_SIGNATURES_READY
  fi
  return $last
}
_JUP_ENV_THIS_JUP=${quote(command)}
zmodload zsh/datetime 2>/dev/null
autoload -Uz add-zsh-hook
add-zsh-hook -D chpwd _jup_env
add-zsh-hook -D precmd _jup_env
add-zsh-hook chpwd _jup_env
add-zsh-hook precmd _jup_env
`;
}
