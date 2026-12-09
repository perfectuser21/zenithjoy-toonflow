import { expect,test } from 'bun:test';
import provider from './toApis';

const local = (mimeType: string) => ({type:'base64' as const,mimeType,data:'YWJjZA=='});
const remote = (url: string) => ({type:'url' as const,url});
function harness({uploadOk = true, baseUrl = "https://api.toapis.cn"}: {uploadOk?: boolean; baseUrl?: string} = {}) {
  const uploads: string[] = [];
  const submits: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const context = {
    config: {apiKey:'fixture',baseUrl},
    signal: new AbortController().signal,
    saveTaskData: async (data: {state: string}) => {calls.push(data.state);},
    tool: {
      fetch: async (value: string, init: RequestInit) => {
        const route = new URL(value);
        expect(route.origin).toBe(baseUrl);
        if (route.pathname.startsWith('/v1/uploads/')) {
          expect(init.body).toBeInstanceOf(FormData);
          expect((init.body as FormData).get('file')).toBeInstanceOf(File);
          uploads.push(route.pathname);
          return uploadOk
            ? Response.json({success:true,data:{url:'https://files.toapis.com/fixture/'+uploads.length}})
            : Response.json({success:false},{status:429});
        }
        if(init.method==='POST'){
          submits.push(JSON.parse(init.body as string));
          return Response.json({id:'video_fixture'},{status:202});
        }
        return Response.json({id:'video_fixture',status:'completed',result:{data:[{url:'https://files.toapis.com/video.mp4'}]}});
      },
      errorMessage: () => '',
    },
  };
  const run = (input: Record<string, unknown>) => provider.generateVideo.call(context as never, {
    model:'seedance-2',prompt:'animate the object',duration:5,ratio:'16:9',...input,
  });
  return {run,uploads,submits,calls};
}

test('上传画布素材，为每种参考素材保留明确角色', async () => {
  const h = harness();
  const result = await h.run({
    mode:['imageReference:9','videoReference:3','audioReference:3'],
    images:[local('image/png'),remote('https://files.toapis.com/already-published.png'),local('image/jpeg')],
    videos:[local('video/mp4')],audios:[local('audio/wav')],
  });
  expect(h.uploads).toEqual(['/v1/uploads/images','/v1/uploads/images','/v1/uploads/videos','/v1/uploads/audios']);
  expect(h.submits).toHaveLength(1);
  expect(h.submits[0]).toMatchObject({
    image_with_roles:[
      {role:'reference_image',url:'https://files.toapis.com/fixture/1'},
      {role:'reference_image',url:'https://files.toapis.com/already-published.png'},
      {role:'reference_image',url:'https://files.toapis.com/fixture/2'},
    ],
    video_with_roles:[{role:'reference_video'}],audio_with_roles:[{role:'reference_audio'}],
  });
  expect(h.calls).toEqual(['submitting','accepted']);
  expect(result[0]?.mediaType).toBe('video');
});

test('上传首尾帧时不生成普通参考图角色', async () => {
  const h = harness();
  await h.run({mode:'startEndRequired',firstFrame:local('image/png'),lastFrame:local('image/jpeg')});
  expect(h.submits[0]?.image_with_roles).toMatchObject([{role:'first_frame'},{role:'last_frame'}]);
});

test('输入组合失败时不发送素材或创建任务', async () => {
  const h = harness();
  await expect(h.run({firstFrame:local('image/png'),images:[local('image/png')]})).rejects.toThrow('不能混用');
  expect(h.uploads).toEqual([]);
  expect(h.submits).toEqual([]);
  expect(h.calls).toEqual([]);
});

test('上传失败时不创建收费生成或写提交状态', async () => {
  const h = harness({uploadOk:false});
  await expect(h.run({images:[local('image/png')]})).rejects.toThrow('HTTP 429');
  expect(h.uploads).toEqual(['/v1/uploads/images']);
  expect(h.submits).toEqual([]);
  expect(h.calls).toEqual([]);
});

test('素材标记按真实索引映射，同一张图允许重复引用', async () => {
  const h = harness();
  await h.run({
    prompt:'{{ref 1}} before {{ref 2}} and again {{ref 3}}',
    referenceOrder:[{type:'image',index:1},{type:'image',index:0},{type:'image',index:1}],
    images:[remote('https://files.toapis.com/one.png'),remote('https://files.toapis.com/two.png')],
  });
  expect(h.submits[0]?.prompt).toBe('图片2 before 图片1 and again 图片2');
  expect(h.uploads).toEqual([]);
});

test('拒绝把 ToAPIs 凭据发到未经配置的域名', async () => {
  const context = {config:{apiKey:'fixture',baseUrl:'https://other.invalid'},signal:new AbortController().signal};
  await expect(provider.generateVideo.call(context as never, {model:'seedance-2',prompt:'test'})).rejects.toThrow('官方 HTTPS');
});


test('国际站省略比例时使用已验证的 16:9，提前拒绝 adaptive', async () => {
  const h = harness({baseUrl:'https://toapis.com'});
  await h.run({ratio:undefined});
  expect(h.submits[0]?.aspect_ratio).toBe('16:9');
  await expect(h.run({ratio:'adaptive',images:[local('image/png')]})).rejects.toThrow('画面比例');
  expect(h.uploads).toEqual([]);
});
