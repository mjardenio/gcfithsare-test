// Reports use the signed-in admin client and fetch every matching page on demand.  
const reportLibraries = new Map();
function loadReportLibrary(path) {
    if (!reportLibraries.has(path)) {
        reportLibraries.set(path, new Promise((resolve, reject) => {
            const script = document.createElement('script'); 
            script.src = path; 
            script.onload = resolve;
            script.onerror = () => { 
                reportLibraries.delete(path);
                script.remove();
                reject(new Error('Report library could not load. Please retry.'));
            };
            document.head.append(script);
        }));
    }
    return reportLibraries.get(path);
}

async function collectToolReport(tool) {
    if(tool==='moderation-activity')return activityBackupReport();
    const users = () => analyticsRows('users', 'id,full_name,username,course,email');
    const apps = () => analyticsRows('expert_applications', '*');
    const directory = async () => {
        const map = new Map();
        for (const person of await users()) {
            map.set(person.id, person);
            const email = String(person.email ?? '').trim().toLowerCase();
            if (email) map.set(email, person);
        }
        return map;
    };
    // Legacy report rows may store a reporter email rather than a user UUID.
    const findPerson = (map, ref) => {
        const key = String(ref ?? '').trim();
        return map.get(key) || (key.includes('@') ? map.get(key.toLowerCase()) : undefined);
    };
    const identify = (map, ref) => {
        const person = findPerson(map, ref);
        return person?.full_name || person?.username || 'Not available';
    };
    const emailOf = person => String(person?.email ?? '').trim() || 'Not available';
    const emailFor = (map, ref) => emailOf(findPerson(map, ref));
    const usernameFor = (map, ref) => adminUsername(findPerson(map, ref));
    const latest = (rows, key) => rows.sort((a, b) => String(b[key] || '').localeCompare(String(a[key] || '')));
    const table = (headers, rows) => ({ headers, rows });
    if (tool === 'total-users') {
        const rows = await users(); // Keep id in the query for pagination, never in the exported columns.
        rows.sort((a,b) => String(a.full_name || a.username || '').localeCompare(b.full_name || b.username || ''));
        return table(['Name','Username','Course','Email Address'], rows.map(u => [u.full_name,u.username,u.course,emailOf(u)]));
    }
    if (tool === 'expert-apps' || tool === 'expert-history') {
        const history = tool === 'expert-history';
        const [records, people] = await Promise.all([apps(), directory()]);
        const rows = latest(records.filter(a => !history || isExpertApplicationDecidedApproved(a)), 'submitted_at');
        return table(['Applicant','Course','Username','Email Address','Status','Submitted','Motivation','Credentials'], rows.map(a => [
            a.full_name || identify(people,a.user_id), a.course || findPerson(people,a.user_id)?.course, usernameFor(people,a.user_id), emailFor(people,a.user_id),
            a.status || 'pending', a.submitted_at, expertWhyText(a), a.credentials
        ]));
    }
    if (tool === 'active-experts') {
        const [people, records] = await Promise.all([
            analyticsRows('users','id,full_name,username,course,expert_title,is_expert,email', q => q.eq('is_expert',true)), apps()
        ]);
        const rows = mergeLatestApprovedApplications(people, records);
        return table(['Name','Username','Course','Email Address','Expert title','Motivation','Credentials'], rows.map(u => [
            u.full_name,adminUsername(u),u.course,emailOf(u),u.expert_title,u.expertApplication && expertWhyText(u.expertApplication),
            u.expertApplication?.credentials
        ]));
    }
    if (tool === 'pending-posts') {
        const [posts, people] = await Promise.all([
            analyticsRows('posts','id,user_id,title,body,category,created_at,status', q => q.in('status',['pending','published','rejected'])), directory()
        ]);
        return table(['Post title','Author','Username','Author email','Category','Status','Submitted','Content'], latest(posts,'created_at').map(p =>
            [p.title,identify(people,p.user_id),usernameFor(people,p.user_id),emailFor(people,p.user_id),p.category,p.status,p.created_at,p.body]));
    }
    if (tool === 'reports') {
        const [flags, people] = await Promise.all([analyticsRows('flagged_content','id,post_id,flagged_by,reason,status,created_at'),directory()]);
        const rows = latest(flags.filter(r=>!String(r.flagged_by||'').toLowerCase().includes('ai')), 'created_at');
        const ids = [...new Set(rows.map(r => r.post_id).filter(Boolean))];
        const titles = new Map();
        for (let start = 0; start < ids.length; start += 80) {
            const {data,error} = await supabase.from('posts').select('id,title').in('id',ids.slice(start,start+80));
            if (error) throw error;
            for (const post of data) titles.set(post.id,post.title);
        }
        return table(['Post title','Post ID','Reported by','Reporter email','Reason','Status','Reported'], rows.map(r =>
            [titles.get(r.post_id),r.post_id,identify(people,r.flagged_by),emailFor(people,r.flagged_by),r.reason,r.status,r.created_at]));
    }
    if (tool === 'reported-accounts') {
        const [rows, people] = await Promise.all([analyticsRows('reported_accounts','id,reported_user_id,reporter_id,reason,details,status,created_at'),directory()]);
        return table(['Account','Account email','Reported by','Reporter email','Reason','Details','Status','Reported'],latest(rows,'created_at').map(r =>
            [identify(people,r.reported_user_id),emailFor(people,r.reported_user_id),identify(people,r.reporter_id),emailFor(people,r.reporter_id),r.reason,r.details,r.status,r.created_at]));
    }
    if (tool === 'counselling-analytics') {
        const range = (typeof gcfsCounsellingAnalyticsRange !== 'undefined' && gcfsCounsellingAnalyticsRange)
            ? gcfsCounsellingAnalyticsRange
            : counsellingAnalyticsDefaultRange();
        const data = await collectCounsellingAnalytics(range.start, range.end);
        return {
            title: 'Counselling bookings by department and course',
            updated: range.end + ' (from ' + range.start + ')',
            headers: COUNSELLING_ANALYTICS_HEADERS,
            rows: counsellingAnalyticsRows({...data,departments:caDepartmentGroups(data)}),
            excelSheets: [
                {name: "Departments", headers: COUNSELLING_ANALYTICS_HEADERS.slice(1), rows: counsellingAnalyticsRows({...data,departments:caDepartmentGroups(data),courses:[]}).map(r=>r.slice(1))},
                {name: "Courses", headers: COUNSELLING_ANALYTICS_HEADERS.slice(1), rows: counsellingAnalyticsRows({...data,departments:[]}).map(r=>r.slice(1))}
            ]
        };
    }
    if (tool === 'ai-blocks') {
        const [rows,people] = await Promise.all([analyticsRows('ai_moderation_attempts','id,user_id,title_preview,reason,created_at'),directory()]);
        return table(['Post preview','User','Username','Email Address','Block reason','Recorded'],latest(rows,'created_at').map(r =>
            [r.title_preview,identify(people,r.user_id),usernameFor(people,r.user_id),emailFor(people,r.user_id),r.reason,r.created_at]));
    }
    throw new Error('Unknown report.');
}

// Real Office Open XML workbook using the existing locally bundled JSZip.
// Inline strings are never interpreted as formulas, even for user-supplied text.
function reportExcelXml(value) {
    return String(value ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g,'').slice(0,32767)
        .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
}
function reportExcelColumn(i) {
    let name='';
    for (i++; i>0; i=Math.floor((i-1)/26)) name=String.fromCharCode(65+(i-1)%26)+name;
    return name;
}
async function reportXlsx(report) {
    const zip = new JSZip();
    const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const pkg='http://schemas.openxmlformats.org/package/2006/relationships';
    const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const sheets=report.excelSheets || [{name:'Report',headers:report.headers,rows:report.rows}];
    const palette=Object.entries(CA_DEPARTMENT_COLORS);
    const fills=['E2EEE6',...palette.map(([,color])=>color)];
    const styles= [0, ...fills.map((_,i)=>i+2)].map((fillId,i)=>`<xf numFmtId="0" fontId="${i===1?1:0}" fillId="${fillId}" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>`).join('');
    zip.file('xl/styles.xml',xml+`<styleSheet xmlns="${ns}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="${fills.length+2}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fills.map(color=>`<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`).join('')}</fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${['left','right','top','bottom'].map(side=>`<${side} style="thin"><color rgb="FFBBC6BF"/></${side}>`).join('')}<diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${fills.length+1}">${styles}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
    const sheetNames=sheets.map((s,i)=>`<sheet name="${reportExcelXml(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('');
    zip.file('xl/workbook.xml',xml+`<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>${sheetNames}</sheets></workbook>`);
    zip.file('_rels/.rels',xml+`<Relationships xmlns="${pkg}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    zip.file('xl/_rels/workbook.xml.rels',xml+`<Relationships xmlns="${pkg}">${sheets.map((_,i)=>`<Relationship Id="rId${i+1}" Type="${rel}/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length+1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`);
    zip.file('[Content_Types].xml',xml+`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
    sheets.forEach((sheet,i)=>{
        const dep=sheet.headers.indexOf('Department');
        const rows=[[report.title || 'GCFitShare report'],[report.updated || ''],sheet.headers,...sheet.rows];
        const last=reportExcelColumn(sheet.headers.length-1);
        const cells=rows.map((row,ri)=>{
            const index=ri>=3 && dep>=0 ? palette.findIndex(([code])=>code===row[dep]) : -1;
            const style=ri===2?1:index>=0?index+2:0;
            return `<row r="${ri+1}">${row.map((value,ci)=>{
                const ref=reportExcelColumn(ci)+(ri+1);
                return typeof value==='number' && Number.isFinite(value) ? `<c r="${ref}" s="${style}" t="n"><v>${value}</v></c>` : `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${reportExcelXml(value)}</t></is></c>`;
            }).join('')}</row>`;
        }).join('');
        const cols=sheet.headers.map((h,ci)=>{
            const max=sheet.rows.reduce((n,row)=>Math.max(n,String(row[ci]??'').length),h.length);
            return `<col min="${ci+1}" max="${ci+1}" width="${Math.min(55,Math.max(14,max+3))}" customWidth="1"/>`;
        }).join('');
        zip.file(`xl/worksheets/sheet${i+1}.xml`,xml+`<worksheet xmlns="${ns}"><dimension ref="A1:${last}${rows.length}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18"/><cols>${cols}</cols><sheetData>${cells}</sheetData><autoFilter ref="A3:${last}${rows.length}"/>${sheet.headers.length>1?`<mergeCells count="2"><mergeCell ref="A1:${last}1"/><mergeCell ref="A2:${last}2"/></mergeCells>`:''}</worksheet>`);
    });
    return zip.generateAsync({type:'blob',compression:'DEFLATE',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}

function initAdminExports() {
    const formats = ['xlsx','pdf'];
    for (const [tool,id] of Object.entries(toolModalMap)) {
        const modal = document.getElementById(id);
        const controls = document.createElement('div');
        controls.className = 'report-actions tool-exports';
        for (const format of formats) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = format === 'xlsx' ? 'Download Excel' : 'Download PDF';
            button.dataset.toolFormat = format;
            controls.append(button);
        }
        modal.querySelector('.modal-body').prepend(controls);
        const hint=document.createElement('p');hint.className='panel-hint';hint.textContent=tool==='counselling-analytics'?'Downloads include the selected date range.':'Downloads include all records in this tool, not only the current search or page.';controls.after(hint);
        controls.addEventListener('click', event => {
            const format = event.target.dataset.toolFormat;
            if (format) exportAdminReport(tool, modal.querySelector('h2').textContent, format, controls);
        });
    }

}

async function exportAdminReport(tool, title, format, controls) {
    if (controls.getAttribute('aria-busy') === 'true') return;
    controls.setAttribute('aria-busy','true');
    const buttons = controls.querySelectorAll(tool==='moderation-activity'?'#backupActivity':'button');
    buttons.forEach(b => { b.disabled = true; });
    try {
        const report = await collectToolReport(tool);
        report.title = title;
        report.updated ??= new Date().toISOString();
        let blob;
        if (format === 'xlsx') {
            await loadReportLibrary('/JS/vendor/jszip.min.js');
            blob = await reportXlsx(report);
        }
        if (format === 'pdf') {
            await loadReportLibrary('/JS/vendor/pdf-lib.min.js');
            blob = await reportPdf(report);
        }
        const link = document.createElement('a');
        const url = URL.createObjectURL(blob);
        link.href = url;
        link.download = 'GC-FitShare-' + tool + '-' + report.updated.replace(/[:.]/g,'-') + '.' + format;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url),30000);
    } catch (error) {
        showAppAlert('Download failed', 'Could not generate the report. ' + (error.message || 'Please retry.'), 'error');
    } finally {
        controls.removeAttribute('aria-busy');
        buttons.forEach(b => { b.disabled = false; });
        if(tool==='moderation-activity') drawActivityPage();
    }
}

async function reportPdf({ title, updated, headers, rows }) {
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const doc = await PDFDocument.create();
    doc.setTitle('GC FitShare | ' + title);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const white = rgb(1,1,1), ink = rgb(.09,.17,.17), teal = rgb(.03,.37,.34);
    const width = 842, height = 595, margin = 28, lineHeight = 12, bottom = 36;
    const colWidth = (width - 2*margin) / headers.length;
    let page, y;
    // Keep normal text selectable. Render lines containing glyphs outside the
    // built-in PDF font with the browser's Unicode font fallback.
    let context;
    function measure(text) {
        try { return font.widthOfTextAtSize(text,9); }
        catch {
            context ??= document.createElement('canvas').getContext('2d');
            context.font = '9px sans-serif';
            return context.measureText(text).width;
        }
    }
    async function drawLine(text,x,baseline) {
        try { font.encodeText(text); }
        catch {
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil((colWidth-8)*3);
            canvas.height = 48;
            const ctx = canvas.getContext('2d');
            ctx.scale(3,3); ctx.font = '9px sans-serif'; ctx.fillStyle = '#172b2b';
            ctx.fillText(text,0,11,colWidth-8);
            const image = await doc.embedPng(canvas.toDataURL('image/png'));
            page.drawImage(image,{x,y:baseline-5,width:canvas.width/3,height:16});
            return;
        }
        page.drawText(text,{x,y:baseline,font,size:9,color:ink});
    }
    function wrap(value) {
        const lines = [];
        for (const paragraph of String(value ?? '').replace(/\r\n?/g,'\n').replace(/\t/g,' ').split('\n')) {
            let line = '';
            for (const word of paragraph.split(/ +/)) {
                const next = line ? line+' '+word : word;
                if (measure(next) <= colWidth-10) { line=next; continue; }
                if (line) lines.push(line);
                line='';
                for (const char of word) {
                    if (line && measure(line+char)>colWidth-10) { lines.push(line); line=''; }
                    line+=char;
                }
            }
            lines.push(line);
        }
        return lines;
    }
    function newPage() {
        page = doc.addPage([width,height]);
        page.drawText('GC FITSHARE',{x:margin,y:height-32,font:bold,size:10,color:teal});
        page.drawText(title,{x:margin,y:height-58,font:bold,size:21,color:ink});
        page.drawText(updated+'    |    '+rows.length+' records',{x:margin,y:height-77,font,size:10,color:ink});
        y=height-96;
        const headerLines = headers.map(h => {
            const lines = [];
            let line = '';
            for (const word of String(h).split(/ +/)) {
                const next = line ? line+' '+word : word;
                if (line && bold.widthOfTextAtSize(next, 9) > colWidth-10) { lines.push(line); line=word; }
                else line=next;
            }
            if (line) lines.push(line);
            return lines;
        });
        const headerHeight = Math.max(24, 12*Math.max(...headerLines.map(lines=>lines.length))+10);
        page.drawRectangle({x:margin,y:y-headerHeight,width:width-margin*2,height:headerHeight,color:teal});
        headerLines.forEach((lines,i)=>lines.forEach((line,j)=>page.drawText(line,{x:margin+i*colWidth+5,y:y-14-j*12,font:bold,size:9,color:white})));
        y-=headerHeight;
    }
    newPage();
    if (!rows.length) page.drawText('No matching records.',{x:margin+5,y:y-22,font,size:11,color:ink});
    for (const [index,row] of rows.entries()) {
        const columns = row.map(wrap);
        const total = Math.max(...columns.map(lines=>lines.length));
        let offset=0;
        const rowHeight=total*lineHeight+8;
        if (rowHeight <= height-120-bottom && y-rowHeight < bottom) newPage();
        while (offset<total) {
            if (y-bottom < lineHeight+8) newPage();
            const count=Math.min(total-offset,Math.floor((y-bottom-8)/lineHeight));
            const bandHeight=count*lineHeight+8;
            page.drawRectangle({x:margin,y:y-bandHeight,width:width-2*margin,height:bandHeight,
                color:index%2 ? rgb(.93,.97,.96) : white,borderWidth:.4,borderColor:rgb(.8,.85,.84)});
            for (const [i,lines] of columns.entries()) {
                for (let j=0;j<count && offset+j<lines.length;j++) {
                    await drawLine(lines[offset+j],margin+i*colWidth+5,y-13-j*lineHeight);
                }
            }
            y-=bandHeight; offset+=count;
        }
    }
    doc.getPages().forEach((p,i)=>p.drawText('Page '+(i+1)+' of '+doc.getPageCount(),
        {x:width-110,y:16,font,size:9,color:ink}));
    return new Blob([await doc.save()],{type:'application/pdf'});
}
