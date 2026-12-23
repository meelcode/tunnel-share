; Tunnel Share Windows installer (NSIS).
; Built on Linux/makensis so Wine is not needed; installs per-machine into
; Program Files, creates shortcuts and the cloudflared isolation firewall rule.
Unicode true
SetCompressor /SOLID lzma
ManifestDPIAware true

!define APP "Tunnel Share"
!define APP_ID "com.meelcode.tunnel-share"
!define EXE "tunnel-share-gui.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TunnelShare"
!define FIREWALL_RULE "TunnelShareCloudflaredIsolation"

Name "${APP}"
OutFile "${OUT}"
InstallDir "$PROGRAMFILES64\${APP}"
RequestExecutionLevel admin
BrandingText "${APP} ${VERSION}"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${APP}"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "${APP} installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright © 2026 MeelCode"

Section "Install"
  SetRegView 64
  SetShellVarContext all
  ; Replace an open copy during upgrades.
  nsExec::Exec 'taskkill /F /T /IM ${EXE}'
  SetOutPath "$INSTDIR"
  File /r "${SRC}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  WinShell::SetLnkAUMI "$DESKTOP\${APP}.lnk" "${APP_ID}"
  CreateDirectory "$SMPROGRAMS\${APP}"
  CreateShortcut "$SMPROGRAMS\${APP}\${APP}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  WinShell::SetLnkAUMI "$SMPROGRAMS\${APP}\${APP}.lnk" "${APP_ID}"
  CreateShortcut "$SMPROGRAMS\${APP}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"

  ; Tor on Windows cannot open files below a non-ASCII profile path; keep its
  ; per-user config and data under ProgramData. The app creates a SID-locked
  ; folder for the current user; the shared root only allows users to create
  ; their own folder (no read/write access to other users' Tor state).
  ReadEnvStr $R0 "PROGRAMDATA"
  StrCmp $R0 "" 0 +2
    StrCpy $R0 "$WINDIR\..\ProgramData"
  CreateDirectory "$R0\Tunnel Share"
  RMDir /r "$R0\Tunnel Share\run"
  RMDir /r "$R0\Tunnel Share\tor-data"
  nsExec::ExecToLog 'icacls "$R0\Tunnel Share" /inheritance:r /remove:g *S-1-5-32-545 /remove:g *S-1-1-0 /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r *S-1-5-32-545:(RX,AD) /Q'

  ; Outbound block for cloudflared.exe. Loopback traffic is still allowed by
  ; Windows Firewall, so cloudflared can only reach the bundled Tor proxy.
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=${FIREWALL_RULE}'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name=${FIREWALL_RULE} dir=out action=block program="$INSTDIR\resources\bin\cloudflared.exe" enable=yes profile=any'

  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "MeelCode"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "EstimatedSize" ${SIZE_KB}
SectionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext all
  nsExec::ExecToLog 'taskkill /F /T /IM ${EXE}'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name=${FIREWALL_RULE}'
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}\Uninstall.lnk"
  WinShell::UninstAppUserModelId "${APP_ID}"
  RMDir "$SMPROGRAMS\${APP}"
  DeleteRegKey HKLM "${UNINST_KEY}"
  RMDir /r "$INSTDIR"
  ReadEnvStr $R0 "PROGRAMDATA"
  StrCmp $R0 "" 0 +2
    StrCpy $R0 "$WINDIR\..\ProgramData"
  RMDir /r "$R0\Tunnel Share"
SectionEnd
