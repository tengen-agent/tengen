#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef SourceDir
  #error SourceDir is required
#endif
#ifndef OutputDir
  #error OutputDir is required
#endif
#ifndef Arch
  #error Arch is required
#endif

; Must match appId in scripts/prepare-pack.js and WINDOWS_APP_USER_MODEL_ID in
; src/main/windows-taskbar-identity.ts, otherwise a pinned shortcut and the running
; application show up as two taskbar buttons.
#define AppUserModelId "com.tengen.desktop"

[Setup]
; Tengen-exclusive Inno Setup AppId (kept in sync with
; native/windows-installer/version.go and build-inno-installer.mjs).
AppId={{3C18E870-2D54-4C2B-A7A6-3E4BD15F37EB}
AppName=Tengen
AppVerName=Tengen {#AppVersion}
AppVersion={#AppVersion}
AppPublisher=Tengen
DefaultDirName={localappdata}\Programs\Tengen
DefaultGroupName=Tengen
OutputDir={#OutputDir}
OutputBaseFilename=Tengen-{#AppVersion}-win-{#Arch}
SetupIconFile={#SourceDir}\versions\{#AppVersion}\resources\build\icon.ico
UninstallDisplayIcon={app}\Tengen.exe
Compression=lzma2/max
SolidCompression=no
PrivilegesRequired=lowest
; Inno Setup 6.7+ defaults to RedirectionGuard=yes, which is inherited by the
; postinstall Tengen.exe process tree and blocks non-admin NTFS junctions such as
; Scoop's apps\<pkg>\current. Safe to disable here because setup runs unelevated.
RedirectionGuard=no
; Skip the directory page when upgrading via the classic Inno fallback wizard so
; users cannot accidentally create a second install location without migration.
DisableDirPage=auto
DisableProgramGroupPage=yes
AllowNoIcons=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no
MinVersion=10.0
VersionInfoVersion={#AppVersion}
Uninstallable=not IsBackgroundUpdate
CreateUninstallRegKey=not IsBackgroundUpdate

#if Arch == "x64"
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#elif Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
  #error Unsupported architecture
#endif

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Default.isl,{#SourcePath}\installer.zh-cn.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Dirs]
Name: "{app}\versions"; Check: IsNotBackgroundUpdate

[Files]
Source: "{#SourceDir}\Tengen.exe"; DestDir: "{app}"; Flags: ignoreversion; Check: IsNotBackgroundUpdate
Source: "{#SourceDir}\current.json"; DestDir: "{app}"; Flags: ignoreversion; Check: IsNotBackgroundUpdate
; app.asar is already an archive. Keeping it uncompressed lets the outer blockmap
; reuse unchanged chunks instead of invalidating one large LZMA2 stream.
Source: "{#SourceDir}\versions\{#AppVersion}\*"; DestDir: "{app}\versions\{#AppVersion}"; Excludes: "resources\app.asar"; Flags: ignoreversion recursesubdirs createallsubdirs; Check: IsNotBackgroundUpdate
Source: "{#SourceDir}\versions\{#AppVersion}\resources\app.asar"; DestDir: "{app}\versions\{#AppVersion}\resources"; Flags: ignoreversion nocompression; Check: IsNotBackgroundUpdate
Source: "{#SourceDir}\versions\{#AppVersion}\*"; DestDir: "{code:GetUpdateVersionDirectory}"; Excludes: "resources\app.asar"; Flags: ignoreversion recursesubdirs createallsubdirs; Check: IsBackgroundUpdate
Source: "{#SourceDir}\versions\{#AppVersion}\resources\app.asar"; DestDir: "{code:GetUpdateVersionDirectory}\resources"; Flags: ignoreversion nocompression; Check: IsBackgroundUpdate

[Icons]
Name: "{group}\Tengen"; Filename: "{app}\Tengen.exe"; AppUserModelID: "{#AppUserModelId}"; Check: IsNotBackgroundUpdate
Name: "{autodesktop}\Tengen"; Filename: "{app}\Tengen.exe"; AppUserModelID: "{#AppUserModelId}"; Tasks: desktopicon; Check: IsNotBackgroundUpdate

[Registry]
Root: HKCU; Subkey: "Software\Classes\tengen"; ValueType: string; ValueName: ""; ValueData: "URL:Tengen Protocol"; Flags: uninsdeletekey; Check: IsNotBackgroundUpdate
Root: HKCU; Subkey: "Software\Classes\tengen"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Check: IsNotBackgroundUpdate
Root: HKCU; Subkey: "Software\Classes\tengen\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\Tengen.exe,0"; Check: IsNotBackgroundUpdate
Root: HKCU; Subkey: "Software\Classes\tengen\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Tengen.exe"" ""%1"""; Check: IsNotBackgroundUpdate

[Run]
Filename: "{app}\Tengen.exe"; Description: "{cm:LaunchProgram,Tengen}"; Flags: nowait postinstall skipifsilent; Check: IsNotBackgroundUpdate

[UninstallDelete]
Type: filesandordirs; Name: "{localappdata}\Tengen\versions"
Type: filesandordirs; Name: "{localappdata}\Tengen\installer"
Type: filesandordirs; Name: "{localappdata}\Tengen\staging"
Type: files; Name: "{localappdata}\Tengen\current.json"

[Code]
function CreateHardLinkW(
  NewFileName: String;
  ExistingFileName: String;
  SecurityAttributes: LongWord
): Boolean;
  external 'CreateHardLinkW@kernel32.dll stdcall';

function IsBackgroundUpdate(): Boolean;
begin
  Result := CompareText(ExpandConstant('{param:TENGENUPDATE|false}'), 'true') = 0;
end;

function IsNotBackgroundUpdate(): Boolean;
begin
  Result := not IsBackgroundUpdate();
end;

function GetUpdateVersionDirectory(Value: String): String;
begin
  Result := AddBackslash(ExpandConstant('{param:TENGENSTOREROOT}')) + 'versions\{#AppVersion}';
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  if IsBackgroundUpdate() and (Trim(ExpandConstant('{param:TENGENSTOREROOT}')) = '') then
  begin
    Log('TENGENSTOREROOT is required for a background update.');
    Result := False;
  end;
end;

procedure SeedUpdaterDifferentialCache();
var
  CacheDirectory: String;
  CachedBlockmapPath: String;
  CachedInstallerPath: String;
  SourceInstallerPath: String;
  TemporaryInstallerPath: String;
begin
  CacheDirectory := Trim(ExpandConstant('{param:TENGENUPDATECACHEDIR|}'));
  if CacheDirectory = '' then
    CacheDirectory := ExpandConstant('{localappdata}\tengen-updater');
  CachedBlockmapPath := AddBackslash(CacheDirectory) + 'current.blockmap';
  CachedInstallerPath := AddBackslash(CacheDirectory) + 'installer.exe';
  SourceInstallerPath := Trim(ExpandConstant('{param:TENGENOUTEREXE|}'));
  if (SourceInstallerPath = '') or not FileExists(SourceInstallerPath) then
    SourceInstallerPath := ExpandConstant('{srcexe}');
  TemporaryInstallerPath := AddBackslash(CacheDirectory) + 'installer.exe.installing';

  if not ForceDirectories(CacheDirectory) then
  begin
    Log('Unable to create updater cache directory: ' + CacheDirectory);
    exit;
  end;

  DeleteFile(TemporaryInstallerPath);
  if not CreateHardLinkW(TemporaryInstallerPath, SourceInstallerPath, 0) then
  begin
    if not FileCopy(SourceInstallerPath, TemporaryInstallerPath, False) then
    begin
      Log('Unable to stage updater installer cache: ' + SourceInstallerPath);
      exit;
    end;
  end;

  if FileExists(CachedInstallerPath) and not DeleteFile(CachedInstallerPath) then
  begin
    DeleteFile(TemporaryInstallerPath);
    Log('Unable to replace updater installer cache: ' + CachedInstallerPath);
    exit;
  end;

  if not RenameFile(TemporaryInstallerPath, CachedInstallerPath) then
  begin
    DeleteFile(TemporaryInstallerPath);
    Log('Unable to commit updater installer cache: ' + CachedInstallerPath);
    exit;
  end;

  { A manually installed version may replace an older cached installer. Remove
    the old blockmap so electron-updater fetches the matching versioned one. }
  DeleteFile(CachedBlockmapPath);
  Log('Updater differential cache seeded: ' + CachedInstallerPath);
end;

var
  LastReportedProgress: Integer;

procedure CurInstallProgressChanged(CurProgress, MaxProgress: Integer);
var
  CurrentProgress: Integer;
  ProgressFilePath: String;
begin
  ProgressFilePath := ExpandConstant('{param:TENGENPROGRESS}');
  if (ProgressFilePath = '') or (MaxProgress <= 0) then
    exit;

  CurrentProgress := (CurProgress * 100) div MaxProgress;
  if CurrentProgress <> LastReportedProgress then
  begin
    LastReportedProgress := CurrentProgress;
    SaveStringToFile(
      ProgressFilePath,
      IntToStr(CurProgress) + ',' + IntToStr(MaxProgress),
      False
    );
  end;
end;

function EscapeJsonString(const Value: String): String;
var
  OutStr: String;
begin
  OutStr := Value;
  StringChangeEx(OutStr, '\', '\\', True);
  StringChangeEx(OutStr, '"', '\"', True);
  Result := OutStr;
end;

procedure WriteBootstrapPointerIfRequested();
var
  DataDir: String;
  PointerDir: String;
  PointerPath: String;
  UpdateCacheDir: String;
  UpdateStoreRoot: String;
  JsonBody: String;
begin
  DataDir := Trim(ExpandConstant('{param:TENGENDATADIR|}'));
  if DataDir = '' then
    exit;
  while (Length(DataDir) > 3) and ((DataDir[Length(DataDir)] = '\') or (DataDir[Length(DataDir)] = '/')) do
    Delete(DataDir, Length(DataDir), 1);

  PointerDir := ExpandConstant('{userappdata}\Tengen');
  PointerPath := AddBackslash(PointerDir) + 'home-pointer.json';
  UpdateCacheDir := AddBackslash(DataDir) + 'updates\cache';
  UpdateStoreRoot := AddBackslash(DataDir) + 'updates\store';

  if not ForceDirectories(PointerDir) then
  begin
    Log('Unable to create bootstrap pointer directory: ' + PointerDir);
    exit;
  end;

  JsonBody :=
    '{' + #13#10 +
    '  "schemaVersion": 1,' + #13#10 +
    '  "tengenHome": "' + EscapeJsonString(DataDir) + '",' + #13#10 +
    '  "updateDirsFollowHome": true,' + #13#10 +
    '  "updateCacheDir": "' + EscapeJsonString(UpdateCacheDir) + '",' + #13#10 +
    '  "updateStoreRoot": "' + EscapeJsonString(UpdateStoreRoot) + '",' + #13#10 +
    '  "updatedAt": "' + GetDateTimeString('yyyy-mm-dd"T"hh:nn:ss"Z"', '-', ':') + '"' + #13#10 +
    '}' + #13#10;
  SaveStringToFile(PointerPath, JsonBody, False);
  DeleteFile(AddBackslash(UpdateStoreRoot) + 'current.json');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if IsBackgroundUpdate() then
    begin
      if not SaveStringToFile(
        AddBackslash(GetUpdateVersionDirectory('')) + '.install-complete',
        '{#AppVersion}',
        False
      ) then
        RaiseException('Failed to write update completion marker.');
    end
    else
    begin
      SeedUpdaterDifferentialCache();
      WriteBootstrapPointerIfRequested();
      DeleteFile(ExpandConstant('{localappdata}\Tengen\current.json'));
    end;
  end;
end;
