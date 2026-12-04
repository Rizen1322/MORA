; Keep the taskbar pin valid across updates. electron-builder's NSIS update replaces
; MORA.exe and can remove/recreate shortcuts; repair the pinned shortcut target too.
!macro customInstall
  ${If} ${FileExists} "$INSTDIR\MORA.exe"
    CreateShortCut "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\MORA.lnk" \
      "$INSTDIR\MORA.exe" "" "$INSTDIR\MORA.exe" 0
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  ${EndIf}
!macroend
