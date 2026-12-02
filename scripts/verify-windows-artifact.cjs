'use strict';
// Inspect the actual PE resources instead of trusting the packaging config.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {NtExecutable,NtExecutableResource,Resource,Data}=require('resedit');
const root=path.resolve(__dirname,'..'),pkg=require('../package.json');
const executable=path.join(root,'release','win-unpacked','NexoraStudio.exe');
const exe=NtExecutable.from(fs.readFileSync(executable),{ignoreCert:true});
const entries=NtExecutableResource.from(exe).entries;
const groups=Resource.IconGroupEntry.fromEntries(entries);
const source=Data.IconFile.from(fs.readFileSync(path.join(root,'assets','app.ico')));
assert.ok(groups.length,'EXE 缺少图标组');
const iconBytes=icon=>Buffer.from(icon.isRaw()?icon.bin:icon.generate());
const generated=groups.flatMap(group=>group.getIconItemsFromEntries(entries)).map(iconBytes);
for(const icon of source.icons)assert.ok(generated.some(actual=>actual.equals(iconBytes(icon.data))),'EXE 内图标与 assets/app.ico 不一致');
const versions=Resource.VersionInfo.fromEntries(entries).flatMap(version=>version.getAllLanguagesForStringValues().map(language=>version.getStringValues(language)));
assert.ok(versions.some(version=>[pkg.version,pkg.version+'.0'].includes(version.ProductVersion) && version.FileVersion===pkg.version && version.ProductName===pkg.build.productName),'EXE 版本或产品名称不一致');
const result={ok:true,version:pkg.version,iconFrames:source.icons.length,executable,versions};
console.log(JSON.stringify(result,null,2));
