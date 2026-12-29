; electron-builder includes this file by its name (build/installer.nsh).
; The app writes its "Send to" row at launch (src/send-to.js); an uninstall takes it away.
!macro customUnInstall
  Delete "$SENDTO\${PRODUCT_NAME}.lnk"
!macroend
