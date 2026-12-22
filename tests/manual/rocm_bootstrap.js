() => {
  const properties=document.querySelector('#app').__vue_app__.config.globalProperties;
  window.__app=properties.$pinia._s.get('app');window.__settings=properties.$pinia._s.get('settings');
  window.__router=properties.$router;window.__calls=[];window.__recoveryFails=true;
  window.__base={backend:'rocm',source:'managed',health:'ready',manifestVersion:'2026.11.2',
    profileId:'win-rocm721',baseFingerprint:'base-a',targetFingerprint:'target-a',installedTargets:['gfx1031'],
    pythonPath:'D:/Pymss/runtime-envs/rocm/Scripts/python.exe',torchVersion:'2.9.1',acceleratorAvailable:true,
    pymssVersion:'2.4.1',pymssCoreVersion:'0.1.11',pymssGraphAvailable:true,coreUpdateSupported:true,
    packages:{torch:true,pymss:true,'pymss-core':true,torchaudio:true},packageVersions:{pymss:'2.4.1','pymss-core':'0.1.11'}};
  window.__runtime={platform:'win32',machine:'AMD64',ready:true,manifestVersion:'2026.11.2',
    installedBackend:'rocm',torchBackend:'rocm',installState:structuredClone(__base),
    installedEnvironments:[structuredClone(__base)],gpuVendors:[],acceleratorAvailable:true,
    environmentRollbackAvailable:true,previousRuntime:{profileId:'win-rocm721',torchVersion:'2.9.0'},
    pymssVersion:'2.4.1',pymssCoreVersion:'0.1.11',packages:__base.packages};
  window.__env={platform:'win32',pythonVersion:'3.12.10',pymssAvailable:true,torchAvailable:true,
    torchBackend:'rocm',cudaAvailable:true,cudaDeviceCount:1,pymssVersion:'2.4.1'};
  window.__report={probeVersion:1,profileId:'win-rocm721',baseFingerprint:'base-a',targetFingerprint:'target-a',
    checkedAt:'2026-11-07T00:00:00Z',status:'partial',cacheReusable:false,deviceCapabilities:[{
      index:0,name:'AMD Radeon RX 6700 XT',gfx:'gfx1031',rawArchitecture:'gfx1031:sramecc-',
      stableId:'unknown',driverVersion:'unknown',basicAvailable:true,modes:[{
        mode:'miopen',status:'partial',basicAvailable:true,checks:[
          {id:'allocation',precision:'fp32',status:'passed',requiredForBasic:true,message:'Device allocation and synchronization completed.'},
          {id:'sdpa',precision:'fp32',status:'failed',requiredForBasic:false,message:'This optional attention operator is unavailable on the selected device.'}]}]}]};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
    transformCallback:()=>1,invoke:async(command,args={})=>{
      __calls.push({command,args});
      if(command==='runtime_info')return structuredClone(__runtime);
      if(command==='get_env_info')return structuredClone(__env);
      if(command==='runtime_env_sizes')return {sizes:{rocm:5368709120},incompleteBackends:[]};
      if(command==='runtime_core_versions')return {packages:{pymss:{currentVersion:'2.4.1',latestVersion:'2.4.1',updateAvailable:false}}};
       if(command==='runtime_install_plan')throw {code:'RUNTIME_PROFILE_INVALID',message:'Multi-architecture installation requires explicit targets.'};
      if(['start_runtime_gpu_probe','cancel_runtime_gpu_probe','start_runtime_rollback','cancel_runtime_install'].includes(command))return true;
      if(command==='recover_runtime'){
        if(__recoveryFails)throw {code:'RUNTIME_RECOVERY_FAILED',message:'The runtime directory is in use.',recoverable:true};
        __runtime.recoveryRequired=false;__runtime.recoveryError=null;return {recovered:true};
      }
      if(command==='start_runtime_install'||command==='start_separation'||command.startsWith('download_'))throw new Error('Forbidden mutation in UI smoke: '+command);
      return null;
    }};
  __app.runtimeInfo=structuredClone(__runtime);__app.envInfo=structuredClone(__env);
  __app.runtimeCoreVersions={packages:{pymss:{currentVersion:'2.4.1',latestVersion:'2.4.1',updateAvailable:false}}};
  __app.ensureRuntimeInfo=async()=>__app.runtimeInfo;
  __app.ensureRuntimeEnvSizes=async()=>{};__app.ensureRuntimeCoreVersions=async()=>__app.runtimeCoreVersions;
  __settings.modelDir='D:/Pymss/Models';__settings.outputDir='D:/Pymss/Output';
}
