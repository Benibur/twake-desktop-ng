; Twake Desktop NG: additions to electron-builder's NSIS installer (per-user, see electron-builder.config.cjs).
; The sync service (resources\bin\twake-vfs.exe) runs on its own, started at logon by a Run key written by the app
; (app/src/main/service-windows.ts): it must be stopped before its exe is replaced or removed.

!macro tdeskStopService
  ; Only this user's twake-vfs.exe (another user's service on the same machine is left alone).
  ReadEnvStr $0 USERNAME
  nsExec::Exec 'taskkill.exe /F /IM twake-vfs.exe /FI "USERNAME eq $0"'
  Pop $1
  Sleep 500
!macroend

; Install or update (electron-updater runs the new installer with --updated /S): stop the service, the app starts it
; again when it is relaunched.
!macro customInit
  !insertmacro tdeskStopService
!macroend

; Uninstall. Also run (silently, with --updated) by an update before the new files are copied: then only the service
; is stopped. On a real uninstall, the service no longer starts at logon and the sync root is unregistered from
; Explorer (files that were on this device stay as plain files; the account stays in the Credential Manager).
!macro customUnInit
  !insertmacro tdeskStopService
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "TwakeDesktopNG.Sync"
    nsExec::Exec '"$INSTDIR\resources\bin\twake-vfs.exe" unregister'
    Pop $1
  ${endIf}
!macroend

; File associations (win.fileAssociations in electron-builder.config.cjs: docx, xlsx, pptx). electron-builder registers
; them just before customInstall, with an English verb ("Open with …"): translated here.
!macro tdeskVerb EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\TwakeDesktopNG.${EXT}\shell\open" "" "Ouvrir avec Twake Desktop NG"
!macroend

!macro customInstall
  !insertmacro tdeskVerb docx
  !insertmacro tdeskVerb xlsx
  !insertmacro tdeskVerb pptx
  ; SHCNE_ASSOCCHANGED: Explorer reloads the associations.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; electron-builder removes our ProgIDs but leaves ".docx" (…) pointing at them: on a real uninstall, give the
; extension back to the other applications (Office, LibreOffice) when it still names ours.
!macro tdeskUnassociate EXT
  ReadRegStr $0 SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${if} $0 == "TwakeDesktopNG.${EXT}"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${endIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    !insertmacro tdeskUnassociate docx
    !insertmacro tdeskUnassociate xlsx
    !insertmacro tdeskUnassociate pptx
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
    ; AppContainer profile of the full-text extraction child (ADR 032, created by the service at its first
    ; extraction): removed with the app. Harmless when it does not exist.
    System::Call 'userenv::DeleteAppContainerProfile(w "TwakeDesktopNG.Extractor") i.r0'
  ${endIf}
!macroend
