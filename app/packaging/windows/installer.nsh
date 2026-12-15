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
