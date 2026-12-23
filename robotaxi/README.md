# Robotaxi Tracker (Dec 23, 2026)
Open index.html. Data in data.json.
Texas: TxDMV TxMCCS roster (no data.texas.gov API), VIN decode Cybercab 5YJA / Model Y 7SAY, daily snapshot diff gross/removals/net. Dec23 2862=2128+734, gross +730, removed 314, net +416.
Florida: no AV registry (FS316.85); FLHSMV extract Dec9: 589=215 Cybercab+374 Model Y. Tampa registered Model Y 43, Cybercab 0 to Tampa address; in-service tracker Dec23: 47 Model Y, 0 Cybercab observed.
Geofence latest: Austin Dec2 ~690 sqmi, Miami Dec7 ~125, Tampa Jul21 ~24 no expansion confirmed.
Phone app: needs one APK (v57) adding generic remote cards + allowlisted WebView, then cards.json/data.json updates no reinstall.
Watch: v59 background listener already vibrates 2/1/0.5mi; not proven fixed - notification permission never requested, stopped-state, phone PollService killed parked. Harden, no 24/7 watch foreground service.
