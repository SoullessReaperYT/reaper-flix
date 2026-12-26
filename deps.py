import base64,json,hashlib,sys,pathlib,subprocess
for n,p in json.load(open('app/package-lock.json'))['packages'].items():
 if not n or p.get('dev'): continue
 data=subprocess.check_output(['curl','-fsSL',p['resolved']])
 assert 'sha512-'+base64.b64encode(hashlib.sha512(data).digest()).decode()==p['integrity']
 out=pathlib.Path(sys.argv[1])/n
 out.mkdir(parents=True,exist_ok=True)
 subprocess.run(['tar','xz','--strip-components=1','-C',out],input=data,check=True)
