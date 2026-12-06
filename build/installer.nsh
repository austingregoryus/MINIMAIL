; Included in the installer and the uninstaller that electron-builder builds
; (package.json: build.nsis.include).
;
; The app registers itself with Windows as a mail app the first time it runs
; (src/mailclient.js has the keys), so that Windows can list it among the
; choices for email links. The uninstaller is what takes that back.
!include LogicLib.nsh

!macro customUnInstall
  DeleteRegValue SHELL_CONTEXT "Software\RegisteredApplications" "Minimail"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Minimail.Url.mailto"
  DeleteRegKey SHELL_CONTEXT "Software\Clients\Mail\Minimail"
  # Every mail app writes the mailto: command below when it is installed. It is
  # used only while Windows has no stored choice, and it goes when it is ours.
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\mailto\shell\open\command" ""
  ${If} $R0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    DeleteRegKey SHELL_CONTEXT "Software\Classes\mailto"
  ${EndIf}
!macroend
