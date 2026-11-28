'use strict';
(() => {
  const $ = id => document.getElementById(id);
  let token = '', devKey = '', hosts = [], vehicles = [], support = [], reviews = [], payments = [], activeQueue = 'bookings', objectUrls = [], sessionGeneration = 0;
  let loading = false, directory = [], overview = null, bookingPage = 1, bookingStatus = 'all', bookingQuery = '', bookingResult = null, bookingRequest = 0, searchTimer, systemStatus = null;
  const headers = () => token ? {Authorization: `Bearer ${token}`} : {'X-Admin-Key': devKey};
  const labels = {pending: 'Awaiting review', more_info: 'More information', approved: 'Approved',
    rejected: 'Rejected', open: 'Open request', resolved: 'Resolved', visible: 'Visible review', hidden: 'Hidden review', ready_for_publication: 'Ready to publish', published: 'Published', suspended: 'Removed from public listings',review_required:'Awaiting bank check',reconciled:'Accepted / Paid'};
  function message(id, text) { $(id).textContent = text; $(id).hidden = !text; }
  function clearPhotos() { for (const url of objectUrls) URL.revokeObjectURL(url); objectUrls = []; }
  function lock() {
    sessionGeneration++;
    for(const dialog of document.querySelectorAll('dialog')){dialog.close();dialog.remove();}
    token = ''; devKey = ''; hosts = []; vehicles = []; support = []; reviews = []; payments = []; clearPhotos();
    for(const k of ['promotions','coupons','users','deletions','posters','referrals','botchat','assistant','tax'])$(k).replaceChildren();
    $('entry').replaceChildren(); $('hosts').replaceChildren(); $('records').replaceChildren(); $('support').replaceChildren(); $('reviews').replaceChildren(); $('payments').replaceChildren(); $('system').replaceChildren();$('bookings').replaceChildren(); $('directory').replaceChildren(); directory=[];overview=null;bookingResult=null;bookingRequest++; $('workspace').hidden = true;
    $('access').hidden = false; $('signout').hidden = true; $('session-label').textContent = 'Secure access';
    $('key').value = ''; $('password').value = '';
  }
  async function api(url, options = {}) {
    let response;
    try { response = await fetch(url, {cache: 'no-store', credentials: 'omit', ...options,
      signal: options.signal || AbortSignal.timeout(25000),
      headers: {...headers(), ...options.headers}}); }
    catch(error){if(error.name==='TimeoutError'||error.name==='AbortError')throw new Error('Connection timed out. Check your connection and retry.');throw new Error('Connection unavailable. Check your connection and retry.');}
    if (response.status === 401 || response.status === 403) {
      lock(); throw new Error('Your session is unavailable or does not have admin permission. Sign in again.');
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || (response.status === 429 ? 'Too many requests. Please wait before retrying.' : 'The request could not be completed. Please retry.'));
    }
    return response;
  }
  async function perform(button, callback) {
    if (loading || button.disabled) return;
    button.disabled = true; message('error', ''); message('notice', '');
    try { await callback(); } catch (error) { message('error', error.message || 'Connection unavailable. Please retry.'); }
    finally { button.disabled = false; }
  }
  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function facts(entries) {
    const list = element('dl', undefined, 'facts');
    for (const [label, value] of entries) {
      const wrapper = element('div'); wrapper.append(element('dt', label), element('dd', value ?? '—')); list.append(wrapper);
    }
    return list;
  }
  const date = value => {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString('en-IN', {timeZone: 'Asia/Kolkata',
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'}) : '—';
  };
  function button(label, callback, className = 'secondary') {
    const node = element('button', label, className); node.type = 'button';
    node.addEventListener('click', () => perform(node, () => callback(node))); return node;
  }
  async function review(url, body, success) {
    await api(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const credential=token||devKey;
    try {
      // Refresh the changed queue instead of downloading every private queue after each decision.
      const kind=url.includes('/support/')?'support':url.includes('/verifications/')?'vehicles':url.includes('/payment/')?'payments':url.includes('/admin/bookings/')?'reviews':url.includes('/hosts/')?'hosts':null;
      if(!kind){await load();}else{
        const endpoint={support:'support',vehicles:'verifications',payments:'payments',reviews:'reviews',hosts:'hosts'}[kind];
        const [rows,stats]=await Promise.all([api('https://zonr-admin.netlify.app/api/admin/'+endpoint).then(r=>r.json()),api('https://zonr-admin.netlify.app/api/admin/overview').then(r=>r.json())]);
        if(credential!==(token||devKey))return;
        if(kind==='hosts'){hosts=rows;directory=await(await api('https://zonr-admin.netlify.app/api/admin/host-directory')).json();}
        else if(kind==='vehicles')vehicles=rows;else if(kind==='support')support=rows;else if(kind==='payments'){payments=rows;await loadBookings();}else reviews=rows.map(item=>({...item,status:item.visible===false?'hidden':'visible'}));
        if(credential!==(token||devKey))return;
        overview=stats;renderCounts();renderOverview();render();
      }
    }catch(error){message('notice',success+' The decision was saved; refresh data to see the latest state.');throw error;}
    message('notice', success);
  }
  function reason(label) {
    const value = window.prompt(`Reason for ${label.toLowerCase()} (required, maximum 500 characters):`);
    if (value === null) return null;
    if (!value.trim() || value.trim().length > 500) { message('error', 'Enter a reason between 1 and 500 characters.'); return null; }
    return value.trim();
  }
  function title(item) {
    const header = element('div', undefined, 'card-header');
    header.append(element('h3', item.name || 'Submission'), element('span', labels[item.status] || item.status?.replaceAll('_',' ') || 'Review', `status ${item.status}`));
    return header;
  }
  async function photos(container, endpoints) {
    const group = element('div', undefined, 'photos'); container.append(group);
    for (const [url, label] of endpoints) {
      if (!token && !devKey) return;
      let response;
      try {
        response = await fetch(url, {headers: headers(), cache: 'no-store', credentials: 'omit'});
        if (response.status === 401 || response.status === 403) { lock(); message('error', 'Your session expired. Sign in to continue.'); return; }
        if (!response.ok) continue;
        const blob = await response.blob();
        if (!container.isConnected || !blob.type.startsWith('image/')) continue;
        const objectUrl = URL.createObjectURL(blob); objectUrls.push(objectUrl);
        const figure = element('figure'), image = element('img'); image.src = objectUrl; image.alt = label;
        figure.append(image, element('figcaption', label)); group.append(figure);
      } catch { if (container.isConnected) group.append(element('p', `${label} unavailable. Refresh to retry.`, 'fine')); }
    }
  }
  function hostCard(item) {
    const card = element('article', undefined, 'glass review-card'), id = encodeURIComponent(item.id);
    const activity=element('p',(item.hostingActive?'● Active for bookings':'● Inactive for new bookings'),'host-activity');activity.style.color=item.hostingActive?'#087a45':'#b3261e';activity.style.fontWeight='700';card.append(activity);
    card.append(title(item), facts([['Parking space',item.title||'Not published'],['Phone', item.phone], ['Address', item.address], ['Hosting authority', item.authority],
      ['Capacity', `${item.capacity} spaces`], ['Vehicles', (item.vehicleTypes||['car']).join(' / ')], ['Charging tariffs', (item.chargers||[]).map(c=>`${c.vehicleType} · ${c.connector} · ${c.powerKw} kW · ${c.ports} ports · ₹${(c.pricePaisePerKwh/100).toFixed(2)}/kWh · ${c.notes}`).join(' | ')||'No configured charger'], ['Accepted plans', rateText(item)], ['Hours (IST)', item.hours],
      ['Safety (host reported)',`CCTV: ${item.cctv||'unspecified'} · ${item.setting||'unspecified'} · Gated: ${item.gated===null||item.gated===undefined?'unspecified':item.gated?'yes':'no'}`], ['Facilities', [item.covered ? 'Covered' : 'Open air', item.ev ? 'EV charging' : null].filter(Boolean).join(' · ')], ['Submitted', date(item.createdAt)]]));
    const contacts=element('section',undefined,'revision');contacts.append(element('h4','Host availability and contact history'),facts([['Awaiting host decision',item.pendingRequests??0],['Unanswered past the start time',item.pastStartRequests??0]]));
    for(const c of item.contactAttempts||[])contacts.append(element('p',date(c.at)+' · '+c.outcome+' · '+c.note));
    if(item.reactivationRequestedAt)contacts.append(element('strong','Host requested reactivation: '+date(item.reactivationRequestedAt)));
    contacts.append(button('Record host contact attempt',async()=>{const note=window.prompt('Contact outcome/details (10–500 characters). Do not include sensitive information.');if(note===null)return;const outcome=window.prompt('Outcome: answered, no_answer, or unreachable','no_answer');if(outcome===null)return;await api('https://zonr-admin.netlify.app/api/admin/hosts/'+id+'/contact',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({note,outcome})});await load();}));
    if(item.status==='published')contacts.append(button('Make host inactive across their listings',async()=>{const reason=window.prompt('Record why this host is unavailable and your contact attempts. Existing bookings remain accessible.');if(reason===null)return;if(!window.confirm('Make all currently published listings for this host inactive? Existing bookings stay accessible. The team can reactivate this group after confirming availability.'))return;const availabilityGroup=crypto.randomUUID(),targets=hosts.filter(h=>h.status==='published'&&(item.ownerId?h.ownerId===item.ownerId:h.id===item.id));for(const h of targets)await api('https://zonr-admin.netlify.app/api/admin/hosts/'+encodeURIComponent(h.id)+'/deactivate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason,availabilityGroup})});await load();},'danger'));
    if(item.status==='suspended')contacts.append(button('Reactivate after contacting host',async()=>{const note=window.prompt('Record host confirmation and reactivation reason (10–500 characters).');if(note===null)return;const targets=item.availabilityGroup?hosts.filter(h=>h.status==='suspended'&&h.ownerId===item.ownerId&&h.availabilityGroup===item.availabilityGroup):[item];for(const h of targets)await api('https://zonr-admin.netlify.app/api/admin/hosts/'+encodeURIComponent(h.id)+'/reactivate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({note})});await load();}));
    card.append(contacts);
    const payoutBox=element('section',undefined,'revision');
    payoutBox.append(element('h4','Private host payout details'),element('p',item.payout?.submitted?'Submitted · ZONR team access only':'Not yet submitted','fine'));
    if(item.payout?.submitted){const details=element('div');payoutBox.append(button('View private payout details',async node=>{
      node.disabled=true;try{const value=await (await api(`/api/admin/hosts/${id}/payout`,{method:'POST'})).json();const d=value.details;
      details.replaceChildren(facts([['Account holder',d.accountName],['Bank',d.bankName],['Account number',d.accountNumber],['IFSC',d.ifsc],['UPI ID',d.upi],['Payout phone',d.phone],['Status',value.status]]));
      const hide=button('Hide payout details',()=>details.replaceChildren());details.append(hide);setTimeout(()=>details.replaceChildren(),60000);
      }catch{message('notice','Private payout details could not be loaded. Retry.');}finally{node.disabled=false;}
    },'secondary'),details);}
    card.append(payoutBox);
    if (item.reason) card.append(element('p', item.reason, 'decision-note'));
    if (item.revisionNote) card.append(element('p', item.revisionNote, 'decision-note'));
    if (item.entrance && Number.isFinite(item.entrance.latitude) && Number.isFinite(item.entrance.longitude)) {
      const link = element('a', 'Inspect the parking entrance ↗', 'map-link');
      link.href = `https://www.openstreetmap.org/?mlat=${item.entrance.latitude}&mlon=${item.entrance.longitude}#map=17/${item.entrance.latitude}/${item.entrance.longitude}`;
      link.target = '_blank'; link.rel = 'noopener noreferrer'; card.append(link);
    }
    if (item.revision) {
      const box = element('section', undefined, 'revision'), revision = item.revision;
      box.append(element('h4', 'Pending listing changes'), facts([['Name', revision.name], ['Phone', revision.phone],
        ['Vehicles', (revision.vehicleTypes||['car']).join(' / ')], ['Charging', (revision.chargers||[]).map(c=>`${c.vehicleType} ${c.connector} ₹${(c.pricePaisePerKwh/100).toFixed(2)}/kWh`).join(' | ')||'None'], ['Address', revision.address], ['Capacity', revision.capacity], ['Accepted plans', rateText(revision)],
        ['Hours', revision.hours], ['Authority', revision.authority], ['Facilities', [revision.covered ? 'Covered' : 'Open air', revision.ev ? 'EV charging' : null].filter(Boolean).join(' · ')]]));
      const actions = element('div', undefined, 'actions');
      for (const [decision, label] of [['approve', 'Approve changes'], ['reject', 'Reject changes']]) {
        actions.append(button(label, async () => {
          const explanation = decision === 'reject' ? reason(label) : '';
          if (explanation === null || decision === 'approve' && !window.confirm('Approve the proposed listing changes?')) return;
          await review(`/api/admin/hosts/${id}/revision`, {decision, reason: explanation}, 'Listing revision reviewed.');
        }, decision === 'approve' ? 'success-action' : 'danger'));
      }
      box.append(actions); card.append(box);
    }
    const actions = element('div', undefined, 'actions');
    if (['pending', 'more_info'].includes(item.status)) {
      for (const [status, label] of [['approved', 'Approve partner'], ['rejected', 'Reject'], ['more_info', 'Request information']]) {
        actions.append(button(label, async () => {
          const explanation = status === 'approved' ? '' : reason(label);
          if (explanation === null || status === 'approved' && !window.confirm('Confirm you checked hosting authority, the space photo, and proof before approving?')) return;
          await review(`/api/admin/hosts/${id}/review`, {status, reason: explanation}, 'Host application reviewed.');
        }, status === 'approved' ? 'success-action' : status === 'rejected' ? 'danger' : 'secondary'));
      }
    }
    if (item.status === 'ready_for_publication') actions.append(button('Publish parking', async () => {
      if (!window.confirm('Publish this parking space after verifying the real photo and Indian entrance pin?')) return;
      await api(`/api/admin/hosts/${id}/publish`, {method: 'POST'}); await load(); message('notice', 'Parking listing published.');
    }, 'success-action'));
    if(item.status==='published') {
      const editor=element('form',undefined,'revision');editor.append(element('h4','Edit parking prices'));
      const fields={};for(const unit of ['hourly','daily','weekly','monthly']) {
        const label=element('label',unit[0].toUpperCase()+unit.slice(1)+' price (₹, blank to disable)');
        const input=element('input');input.type='number';input.min='1';input.max='1000000';input.step='1';input.value=(item.rates||{hourly:item.price})[unit]??'';label.append(input);editor.append(label);fields[unit]=input;
      }
      const vehicleFields={};for(const kind of (item.vehicleTypes||['car'])){const group=element('fieldset'),legend=element('legend',kind==='bike'?'Bike / scooter prices':'Car / SUV prices');group.append(legend);vehicleFields[kind]={};for(const unit of ['hourly','daily','weekly','monthly']){const label=element('label',unit[0].toUpperCase()+unit.slice(1)+' (₹, blank uses plan price)'),input=element('input');input.type='number';input.min='1';input.max='1000000';input.step='1';input.value=item.vehicleRates?.[kind]?.[unit]??'';label.append(input);group.append(label);vehicleFields[kind][unit]=input;}editor.append(group);}
      const feeLabel=element('label','Platform fee per booking (₹, new orders only)');const fee=element('input');fee.type='number';fee.min='0';fee.max='1000';fee.step='.01';fee.required=true;fee.value=(item.platformFeePaise||0)/100;feeLabel.append(fee);editor.append(feeLabel);
      const explanation=element('textarea');explanation.placeholder='Reason for price change';explanation.maxLength=500;explanation.required=true;editor.append(explanation);
      const save=element('button','Save parking prices');save.type='submit';editor.append(save);
      editor.addEventListener('submit',async event=>{event.preventDefault();const rates={};for(const [unit,input] of Object.entries(fields))if(input.value.trim())rates[unit]=Number(input.value);
        const vehicleRates={};for(const [kind,inputs] of Object.entries(vehicleFields)){vehicleRates[kind]={...rates};for(const [unit,input] of Object.entries(inputs))if(input.value.trim())vehicleRates[kind][unit]=Number(input.value);}
        if(!window.confirm('Apply these prices to new booking requests? Existing booking quotes stay unchanged.'))return;
        await perform(save,()=>review(`/api/admin/hosts/${id}/pricing`,{rates,vehicleRates,platformFeePaise:Math.round(Number(fee.value)*100),reason:explanation.value.trim()},'Prices updated for new requests.'));
      });card.append(editor);
      actions.append(button('Remove from public listings',async()=>{
        const explanation=reason('Remove this listing');if(explanation===null)return;
        if(!window.confirm('Remove this listing from search and prevent new bookings? Existing bookings and payment history will be retained.'))return;
        await review(`/api/admin/hosts/${id}/deactivate`,{reason:explanation},'Listing removed. Existing booking history retained.');
      },'danger'));
    }
    actions.prepend(button('Edit listing, photos and fees',()=>editListing(item)));
    card.append(actions); return card;
  }
  function vehicleCard(item) {
    const card = element('article', undefined, 'glass review-card'), id = encodeURIComponent(item.id);
    card.append(title(item), facts([['Number plate', item.plate], ['Vehicle', (item.electric?'EV ':'')+(item.vehicleType==='Motorcycle'?'Bike / scooter':item.vehicleType)], ['Country', item.country], ['Owner account',item.owner?.id], ['Owner email',item.owner?.email], ['Owner phone',item.owner?.phone], ['Submitted', date(item.createdAt)]]));
    if (item.reason) card.append(element('p', item.reason, 'decision-note'));
    if (item.status === 'pending') {
      const actions = element('div', undefined, 'actions');
      for (const [status, label] of [['approved', 'Approve vehicle'], ['rejected', 'Reject']]) actions.append(button(label, async () => {
        const explanation = status === 'rejected' ? reason(label) : '';
        if (explanation === null || status === 'approved' && !window.confirm('Confirm you verified the licence, registration certificate, vehicle photo, and number plate?')) return;
        await review(`/api/verifications/${id}/review`, {status, reason: explanation}, 'Vehicle submission reviewed.');
      }, status === 'approved' ? 'success-action' : 'danger'));
      card.append(actions);
    }
    return card;
  }
  function supportCard(item) {
    const card = element('article', undefined, 'glass review-card'), id = encodeURIComponent(item.id);
    card.append(title({...item, name: item.category ? item.category.replaceAll('_', ' ') : 'Support request'}),
      facts([['Account', item.email], ['Submitted', date(item.createdAt)], ['Ticket',item.ticketNumber||item.id],['Request ID', item.id]]),
      element('p', item.message || 'No message provided.', 'decision-note'));
    if(item.chat?.length){const thread=element('details');thread.append(element('summary','Chat conversation'));for(const m of item.chat)thread.append(element('p',`${m.role==='user'?'Customer':m.role==='staff'?'ZONR support':'Automated assistant'}: ${m.text}`,'decision-note'));card.append(thread);}
    if (item.reply) card.append(element('p', `Current reply: ${item.reply}`, 'decision-note'));
    const label = element('label', 'Reply to the customer'); label.htmlFor = `reply-${id}`;
    const reply = element('textarea'); reply.id = `reply-${id}`; reply.maxLength = 2000; reply.rows = 4;
    reply.value = item.source==='chat'?'':item.reply||''; reply.placeholder = 'Write a clear, actionable response. Maximum 2,000 characters.';
    const actions = element('div', undefined, 'actions');
    for (const [status, name] of [['open', 'Save reply / keep open'], ['resolved', 'Reply and resolve']])
      actions.append(button(name, async () => {
        if (!reply.value.trim()) { message('error', 'Write a response before saving.'); return; }
        if (status === 'resolved' && !window.confirm('Confirm this request has been addressed before resolving it.')) return;
        await review(`/api/admin/support/${id}/review`, {status, reply: reply.value.trim()}, 'Support response saved.');
      }, status === 'resolved' ? 'success-action' : 'secondary'));
    card.append(label, reply, actions); return card;
  }
  function matches(item) {
    const query = $('search').value.trim().toLowerCase(), filter = $('filter').value;
    return (filter === 'reference_due' ? ['reconciled','refunded'].includes(item.status)&&(!item.utr||item.reconciliation?.method==='admin_attestation'&&!item.referenceAudit) : filter === 'all' || filter === 'revision' ? filter !== 'revision' || Boolean(item.revision) : item.status === filter) &&
      (!query || [item.name, item.title, item.address, item.phone, item.plate, item.vehicleType, item.email, item.category, item.ticketNumber, item.message, item.spaceName, item.comment, item.author,item.id,item.orderId,item.utr,item.owner?.email,item.owner?.phone].some(value => String(value || '').toLowerCase().includes(query)));
  }
  function rateText(item) {
    const rates = item.rates || {hourly:item.price};
    const names={hourly:'hour',daily:'day (24 hours)',weekly:'week (7 days)',monthly:'month (30 days)'};
    return Object.entries(rates).map(([unit,price])=>`₹${price} / ${names[unit] || unit}`).join(' · ');
  }
  function reviewCard(item) {
    const card=element('article', undefined, 'glass review-card');
    card.append(title({...item,name:item.spaceName}),facts([['Rating',`${item.rating} / 5`],['Customer',item.author],['Verified stay',item.id],['Submitted',date(item.createdAt)]]),element('p',item.comment,'decision-note'));
    if(item.moderationReason)card.append(element('p',item.moderationReason,'decision-note'));
    card.append(button(item.visible===false?'Restore review':'Hide review',async()=>{
      const explanation=reason('review moderation');if(explanation===null)return;
      await review(`/api/admin/bookings/${encodeURIComponent(item.id)}/review`,{visible:item.visible===false,reason:explanation},'Review visibility updated.');
    }));
    return card;
  }
  function paymentCard(item) {
    const card=element('article',undefined,'glass review-card');
    card.dataset.bookingId=item.id;
    const heading=title(item);heading.querySelector('.status').textContent={pending:'Awaiting payment',creating:'Creating payment',failed:'Payment failed',review_required:'Awaiting bank check',reconciled:'Accepted / Paid'}[item.status]||item.status.replaceAll('_',' ');
    card.append(heading,facts([['Charge type',item.kind||'parking'],['Booking',item.reference||item.id],['Payment reference',item.paymentReference||item.orderId],['Collection UPI',item.receiverUpi||'Historical account: verify bank receipt'],['Payee',item.payeeName||'See original bank receipt'],['UPI transaction note',item.upiReference||'Not supplied'],['Charges',`₹${((item.baseAmountPaise??item.amountPaise)/100).toFixed(2)}`],['Platform fee',`₹${((item.platformFeePaise??0)/100).toFixed(2)}`],['Amount',`₹${(item.amountPaise/100).toFixed(2)}`],['Bank reference',item.utr||'Not reported'],['Booking status',item.bookingStatus],['Reported',date(item.reportedAt||item.createdAt)]]));
    if(item.manualReview)card.append(element('p',`Message sent to customer: ${item.manualReview.note} · ${item.manualReview.retryAllowed?'Funds not received · retry allowed':'Uncertain · retry blocked'}`,'decision-note'));
    if(item.refundReviewRequired)card.append(element('p','Cancellation or multiple payment reports: reconcile each transfer and arrange any refund separately. This action does not issue a refund.','decision-note'));
    if(item.extraReferences?.length)card.append(element('p',`Additional bank references: ${item.extraReferences.join(', ')}`,'decision-note'));
    if(item.reconciliation)card.append(element('p',`Accepted / Paid ${date(item.reconciliation.at)} · ${item.reconciliation.note}`,'decision-note'));
    if(item.refund)card.append(facts([['Refund',item.refund.status],['Reason',item.refund.reason],['Refund amount',money(item.refund.amountPaise)],['Outgoing reference',item.refund.utr||'Not recorded'],['Host recovery',item.refund.hostRecoveryRequired?'Prior host payout exists; recover separately':'No prior host payout recorded']]));
    if(['reconciled','refunded'].includes(item.status)&&(!item.utr||item.reconciliation?.method==='admin_attestation'&&!item.referenceAudit)){
      const form=element('form',undefined,'revision'),label=element('label','Day-end bank reference · required to close this payment'),input=element('input');input.inputMode='numeric';input.pattern='[0-9]{12}';input.maxLength=12;input.required=true;input.placeholder='12-digit bank reference';input.value=item.utr||'';label.append(input);form.append(label);
      const save=element('button','Save bank reference');save.type='submit';form.append(save);
      form.addEventListener('submit',e=>{e.preventDefault();if(!form.reportValidity())return;perform(save,()=>review('https://zonr-admin.netlify.app/api/admin/bookings/'+encodeURIComponent(item.id)+'/payment/reference',{kind:item.kind||'parking',orderId:item.orderId,utr:input.value.trim()},'Day-end bank reference saved.'));});card.append(form);
    }
    if(item.status==='reconciled'&&!item.refund)card.append(button('Open refund review',async()=>{const note=window.prompt('Reason for refund review (10–500 characters). Entry and unpaid host payouts will be blocked.');if(note===null)return;if(!window.confirm('Freeze this charge for refund review? This does not send money or cancel the booking.'))return;await review('https://zonr-admin.netlify.app/api/admin/bookings/'+item.id+'/payment/refund/request',{kind:item.kind||'parking',orderId:item.orderId,note},'Refund review opened. Complete banking separately.');}));
    if(item.refund?.status==='requested'&&item.refund.amountPaise<item.amountPaise)card.append(button('Review full-refund exception',async()=>{const fullRefundReason=window.prompt('Exception: service_failure, duplicate_payment, statutory_remedy, or platform_cancellation');if(fullRefundReason===null)return;const note=window.prompt('Evidence supporting a full refund (10–500 characters):');if(note===null)return;await review('https://zonr-admin.netlify.app/api/admin/bookings/'+item.id+'/payment/refund/request',{kind:item.kind||'parking',orderId:item.orderId,fullRefundReason:fullRefundReason.trim(),note},'Full-refund exception recorded; transfer still requires separate bank action.');}));
    if(item.refund?.status==='requested')card.append(button('Record completed refund',async()=>{const utr=window.prompt('Outgoing refund bank reference after independently completing the refund:');if(utr===null)return;const note=window.prompt('Verified refund receipt evidence (10–500 characters):');if(note===null)return;if(!window.confirm('I independently transferred and verified '+money(item.refund.amountPaise)+' back to this customer. Record the receipt?'))return;await review('https://zonr-admin.netlify.app/api/admin/bookings/'+item.id+'/payment/refund/record',{kind:item.kind||'parking',orderId:item.orderId,amountPaise:item.refund.amountPaise,utr:utr.trim().toUpperCase(),note},'Refund receipt recorded. No money was transferred by this website.');}));
    if(item.status==='review_required') {
      const target=element('p');target.dataset.reviewAt=String(item.reportedAt||Date.parse(item.createdAt));card.append(target);queueMicrotask(reviewTargets);

      card.append(element('p','Check the official bank statement or transaction record independently. A checkout callback or bank-alert report alone is insufficient.','fine'));
      const decisions=element('div',undefined,'actions');decisions.style.flexWrap='wrap';card.append(decisions);
      decisions.append(button('Accepted / Paid',async()=>{
        await review(`/api/admin/bookings/${encodeURIComponent(item.id)}/payment/accept`,{kind:item.kind||'parking',orderId:item.orderId},'Payment accepted. Confirmed eligible bookings now have their entry QR.');
      },'primary'));
      decisions.append(button('Not paid / unable to verify',async()=>{const note=window.prompt('Bank-check result (10–500 characters). Do not ask the user to pay again if debited.');if(note===null)return;const retryAllowed=window.confirm('Were funds definitely NOT received? OK allows the customer to pay again. Cancel records an uncertain result and keeps duplicate payment blocked.');await api('https://zonr-admin.netlify.app/api/admin/bookings/'+item.id+'/payment/not-verified',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:item.kind||'parking',orderId:item.orderId,note,retryAllowed})});await load();message('notice','Verification result sent to the customer.');},'danger'));
    }
    return card;
  }
  function renderEntry(){
    const root=$('entry');root.replaceChildren(element('p','Booking entry QR status · newest payments first. Customers receive their QR after bank verification and booking confirmation. Only a validated host scan records arrival.'));
    const seen=new Set();
    for(const item of payments){
      if(item.kind!=='parking'||seen.has(item.id))continue;seen.add(item.id);
      const entry=item.entry||{},status=entry.eligible?(entry.arrivedAt?'Arrival recorded':entry.issued?'QR ready':'QR available to customer'):'QR blocked / expired';
      const card=element('article',undefined,'glass review-card');
      card.append(element('h3',item.name),facts([['Booking',item.reference||item.id],['Customer',entry.customerName||'Parking customer'],['Vehicle',entry.vehicle||'Not recorded'],['Payment',labels[item.status]||item.status],['Entry QR',status],['Valid from',date(entry.validFrom)],['Valid until',date(entry.validUntil)],['Host scanned',entry.arrivedAt?date(entry.arrivedAt):'Not scanned']]));if(entry.eligible)card.append(button('View entry QR',async()=>{
        const generation=sessionGeneration,credential=token||devKey;
        const pass=await(await api('https://zonr-admin.netlify.app/api/admin/bookings/'+encodeURIComponent(item.id)+'/entry-pass')).json();
        if(generation!==sessionGeneration||!credential||credential!==(token||devKey))return;
        const dialog=modal('Booking entry QR'),image=element('img');
        const url=URL.createObjectURL(new Blob([pass.svg],{type:'image/svg+xml'}));image.src=url;image.alt='Entry QR for '+pass.reference;image.width=320;image.style.maxWidth='100%';
        const expires=Date.parse(pass.validUntil),timer=setInterval(()=>{if(Date.now()>=expires){image.remove();dialog.append(element('p','Entry QR expired.'));clearInterval(timer);URL.revokeObjectURL(url);}},1000);
        const release=()=>{clearInterval(timer);URL.revokeObjectURL(url);};dialog.addEventListener('close',release,{once:true});dialog.addEventListener('cancel',release,{once:true});
        dialog.append(image,facts([['Booking',pass.reference],['Valid from',date(pass.validFrom)],['Valid until',date(pass.validUntil)]]));
      }));root.append(card);
    }
    if(!seen.size)root.append(element('p','No parking payment records yet.','empty'));
    root.append(button('Host payouts and scanned arrivals',()=>payoutQueue()));
  }
  function render() {
    clearPhotos();
    $('entry').hidden=activeQueue!=='entry';$('entry-tab').setAttribute('aria-pressed',String(activeQueue==='entry'));
    for(const kind of ['promotions','coupons','users','deletions','posters','referrals','assistant','tax','cash','earnings']){$(kind).hidden=activeQueue!==kind;$(kind+'-tab').setAttribute('aria-pressed',String(activeQueue===kind));}
    $('system').hidden=activeQueue!=='system';$('system-tab').setAttribute('aria-pressed',String(activeQueue==='system'));
    $('bookings').hidden=activeQueue!=='bookings'; $('directory').hidden=activeQueue!=='directory';
    $('bookings-tab').setAttribute('aria-pressed',String(activeQueue==='bookings'));$('directory-tab').setAttribute('aria-pressed',String(activeQueue==='directory'));
    $('review-toolbar').hidden=['entry','bookings','directory','system','promotions','coupons','users','deletions','posters','referrals','assistant','tax','cash','earnings'].includes(activeQueue);
    const queues={hosts:{rows:hosts,node:$('hosts'),build:hostCard},vehicles:{rows:vehicles,node:$('records'),build:vehicleCard},support:{rows:support.filter(r=>r.source!=='chat'),node:$('support'),build:supportCard},botchat:{rows:support.filter(r=>r.source==='chat'),node:$('botchat'),build:supportCard},reviews:{rows:reviews,node:$('reviews'),build:reviewCard},payments:{rows:payments,node:$('payments'),build:paymentCard}};
    for(const [key,queue] of Object.entries(queues)) {
      queue.node.replaceChildren();queue.node.hidden=activeQueue!==key;
      $(key+'-tab').setAttribute('aria-pressed',String(activeQueue===key));
    }
    if(['cash','earnings'].includes(activeQueue)){renderCashDirectory(activeQueue);return;}
    if(['assistant','tax'].includes(activeQueue)){renderFeature(activeQueue);return;}
    if(activeQueue==='deletions'){renderDeletions();return;}
    if(['users','posters','referrals'].includes(activeQueue)){renderCommunity(activeQueue);return;}
    if(['promotions','coupons'].includes(activeQueue)){renderOffers(activeQueue);return;}
    if(activeQueue==='entry'){renderEntry();return;}
    if(activeQueue==='system'){renderSystem();return;}
    if(activeQueue==='bookings'){renderBookings();return;}
    if(activeQueue==='directory'){renderDirectory();return;}
    if(activeQueue==='hosts'){renderHostMaster();return;}
    const selected=queues[activeQueue],rows=selected.rows.filter(matches),target=selected.node;
    if(activeQueue==='payments')target.append(element('p',`${payments.filter(p=>['reconciled','refunded'].includes(p.status)&&(!p.utr||p.reconciliation?.method==='admin_attestation'&&!p.referenceAudit)).length} accepted payments need a day-end bank reference.`),button('Host payouts and scanned arrivals',()=>payoutQueue()),element('p','Verify customer bank receipts first. A paid booking receives its entry QR; only a host scan unlocks the host payout queue.')) ;
    if (!rows.length) target.append(element('p', ({hosts:'No parking partners',vehicles:'No vehicles',support:'No support requests',reviews:'No customer reviews',payments:'No payment attempts'}[activeQueue]||'No records')+' match this view.', 'empty'));
    for (const item of rows) {
      const card = selected.build(item); target.append(card);
      if (['support','botchat','reviews','payments'].includes(activeQueue)) continue;
      const id = encodeURIComponent(item.id);
      // Photos are limited to the displayed queue. Existing object URLs are revoked on every refresh.
      const endpoints = activeQueue === 'hosts' ? [
        ...Array.from({length:item.photoCount||1},(_,i)=>[`/api/hosts/${id}/photos/space?index=${i}`,`Parking space ${i+1}`]),
        [`/api/hosts/${id}/photos/proof`, 'Hosting proof'],
        ...Array.from({length:item.publicPhotoCount||0},(_,i)=>[`/api/hosts/${id}/photos/listing?index=${i}`,`Public parking photo ${i+1}`])]
        : [[`/api/verifications/${id}/photos/licence`, 'Driving licence'], ...(item.rcSubmitted ? [[`/api/verifications/${id}/photos/rc`, 'Vehicle registration certificate']] : []), [`/api/verifications/${id}/photos/vehicle`, 'Vehicle']];
      const documents = button('Load private documents', async node => {
        await photos(card, endpoints); node.remove();
      });
      card.append(element('div', undefined, 'actions')); card.lastElementChild.append(documents);
    }
  }
  let hostPage=1;
  function renderHostMaster(){
    const root=$('hosts'),rows=hosts.filter(matches),grouped=new Map();
    for(const h of rows){const key=h.ownerId||h.id;if(!grouped.has(key))grouped.set(key,[]);grouped.get(key).push(h);}
    const groups=[...grouped.entries()].sort((a,b)=>String(a[1][0].name).localeCompare(String(b[1][0].name)));
    hostPage=Math.max(1,Math.min(hostPage,Math.max(1,Math.ceil(groups.length/12))));
    root.append(element('h2','Host management'),element('p',groups.length+' matching hosts · '+rows.length+' listings. Active means published for new bookings, not online presence.'));
    const grid=element('div',undefined,'host-master-grid');
    for(const [owner,items] of groups.slice((hostPage-1)*12,hostPage*12)){
      const all=hosts.filter(h=>(h.ownerId||h.id)===owner),h=items[0],active=all.filter(h=>h.status==='published').length;
      const c=element('article',undefined,'glass review-card');c.append(element('h3',h.name||'Hosting partner'),element('p',h.phone||'No contact recorded'),facts([['Hosting status',active?'● Active listings':'● No active listings'],['Listings',all.length],['Published',active],['Inactive',all.filter(h=>['inactive','suspended'].includes(h.status)).length],['Requests awaiting decision',all.reduce((n,h)=>n+(h.pendingRequests||0),0)]]),button('View host details',()=>hostDetails(owner)));
      grid.append(c);
    }
    root.append(grid);
    if(!groups.length)root.append(element('p','No hosts match this search.'));
    const pages=element('div',undefined,'detail-tabs');if(hostPage>1)pages.append(button('Previous hosts',()=>{hostPage--;render();}));pages.append(element('span','Page '+hostPage));if(hostPage*12<groups.length)pages.append(button('More hosts',()=>{hostPage++;render();}));root.append(pages);
  }
  async function financialPanel(root,id){
    root.replaceChildren(element('p','Loading authoritative financial totals…'));
    try{const r=await(await api('https://zonr-admin.netlify.app/api/admin/users/'+encodeURIComponent(id)+'/financials')).json();if(!root.isConnected)return;
      const money=n=>'₹'+(n/100).toFixed(2);root.replaceChildren(element('h3','Financial report · '+r.currency),element('p',r.period+' · '+date(r.asOf)),facts([['Customer spending · completed payments, net of paid refunds',money(r.completedCustomerSpendingPaise)],['Customer refunds transferred · all booking states',money(r.customerRefundsPaidPaise)],['Host gross eligible completed revenue',money(r.hostGrossEligiblePaise)],['Host net payout entitlement · current model',money(r.hostNetEntitlementPaise)],['Confirmed host transfers paid out',money(r.hostPaidOutPaise)],['Eligible completed revenue awaiting transfer',money(r.hostPendingPayoutPaise)],['Verified platform revenue from these host bookings',money(r.verifiedPlatformRevenuePaise)]]),element('p',r.definition));
      if(r.unattributedTransferCount)root.append(element('p',r.unattributedTransferCount+' historical transfers lack recipient ownership and are excluded from attributed paid-out totals.'));
      if(r.excludedMockPayments)root.append(element('p',r.excludedMockPayments+' explicitly marked fixture/mock payments excluded.'));
    }catch(e){if(root.isConnected)root.replaceChildren(element('p',e.message,'notice error'),button('Retry financial report',()=>financialPanel(root,id)));}
  }
  function hostDetails(owner){
    const d=modal('Host details');d.dataset.hostDetail=owner;const tabs=element('nav',undefined,'detail-tabs'),body=element('section');d.append(tabs,body);let generation=0,current='Overview',page=1;
    const names=['Overview','Parking listings','EV charging','Bookings','Earnings and payouts','Payment history','Verification and approval','Activity and audit'];
    async function show(name){current=name;const request=++generation;body.replaceChildren(element('p','Loading host details…'));for(const b of tabs.children)b.setAttribute('aria-pressed',String(b.textContent===name));
      try{
        if(name==='Earnings and payouts'){const panel=element('section');body.replaceChildren(panel);const linked=hosts.some(h=>h.ownerId===owner);if(!linked){panel.append(element('p','This legacy listing is not linked to a host account. Financial attribution requires verified ownership.'));return;}await financialPanel(panel,owner);return;}
        const value=await(await api('https://zonr-admin.netlify.app/api/admin/host-management/'+encodeURIComponent(owner)+'?page='+page)).json();if(!d.isConnected||request!==generation)return;
        const listings=value.listings;body.replaceChildren();
        if(name==='Overview')body.append(facts([['Host',listings[0]?.name],['Phone',listings[0]?.phone],['Listings',listings.length],['Published and active',listings.filter(h=>h.status==='published').length],['Owner paused',listings.filter(h=>h.status==='inactive').length],['Suspended',listings.filter(h=>h.status==='suspended').length]]),button('Open host user account',()=>{if(value.ownerId)userDetails(value.ownerId);else message('notice','This legacy listing must be linked to an account first.');}),button('View authoritative financial report',()=>show('Earnings and payouts')));
        else if(['Parking listings','EV charging','Verification and approval'].includes(name)){
          const selected=name==='EV charging'?listings.filter(h=>h.chargers?.length):listings;
          if(!selected.length)body.append(element('p','No configured EV charging stations for this host.'));
          for(const h of selected){const card=hostCard(h);card.append(button('View listing photos and proof',()=>photos(card,[['https://zonr-admin.netlify.app/api/hosts/'+encodeURIComponent(h.id)+'/photos/space','Parking photo'],['https://zonr-admin.netlify.app/api/hosts/'+encodeURIComponent(h.id)+'/photos/proof','Hosting proof']])));body.append(card);}
        }else if(name==='Activity and audit'){
          for(const h of listings){body.append(element('h3',h.title||h.address));for(const c of h.contactAttempts||[])body.append(element('p',date(c.at)+' · '+c.outcome+' · '+c.note));for(const c of h.activity||[])body.append(element('p',date(c.at)+' · '+c.action+' · '+(c.reason||'')));}body.append(button('Account administrative audit',()=>userDetails(owner)));
        }else{
          if(!value.bookings.length)body.append(element('p','No bookings on this page.'));
          for(const b of value.bookings){const c=element('article',undefined,'revision');c.append(element('h3',b.spaceName),facts([['Booking',b.reference],['State',b.status],['Arrival',date(b.start)],['Departure',date(b.end)],['Scanned arrival',date(b.arrivalAt)]]));
            if(name==='Payment history')for(const p of b.payments)c.append(facts([['Payment',p.paymentReference],['Status',p.status],['Amount','₹'+(p.amountPaise/100).toFixed(2)],['Refund',p.refund?'₹'+(p.refund.amountPaise/100).toFixed(2)+' · '+p.refund.status:'None']]));
            if(b.charging)c.append(facts([['Charging',b.charging.status],['Recorded energy',b.charging.energyWh==null?'Not measured':b.charging.energyWh/1000+' kWh']]));body.append(c);
          }
          if(page>1)body.append(button('Newer host records',()=>{page--;show(current);}));if(value.hasMore)body.append(button('Older host records',()=>{page++;show(current);}));
        }
      }catch(e){if(d.isConnected&&request===generation)body.replaceChildren(element('p',e.message,'notice error'),button('Retry host details',()=>show(current)));}
    }
    for(const name of names)tabs.append(button(name,()=>{page=1;show(name);}));d._hostRefresh=()=>show(current);show(current);
  }
  function renderCounts() {
      $('host-count').textContent = hosts.length; $('vehicle-count').textContent = vehicles.length;
      $('pending-count').textContent = [...hosts, ...vehicles].filter(item => ['pending', 'more_info'].includes(item.status) || item.revision).length + support.filter(item => item.status === 'open').length;
      $('publish-count').textContent = hosts.filter(item => item.status === 'ready_for_publication').length;
  }
  async function load() {
    const credential=token||devKey;
    loading = true; $('refresh').disabled = true;
    try {
      const responses = await Promise.all([api('https://zonr-admin.netlify.app/api/admin/hosts'), api('https://zonr-admin.netlify.app/api/admin/verifications'), api('https://zonr-admin.netlify.app/api/admin/support'), api('https://zonr-admin.netlify.app/api/admin/reviews'),api('https://zonr-admin.netlify.app/api/admin/payments'),api('https://zonr-admin.netlify.app/api/admin/overview'),api('https://zonr-admin.netlify.app/api/admin/host-directory'),api('https://zonr-admin.netlify.app/api/admin/system')]);
      const data=await Promise.all(responses.map(response => response.json()));
      if(credential!==(token||devKey))return;
      [hosts, vehicles, support, reviews,payments,overview,directory,systemStatus] = data;
      if (![hosts,vehicles,support,reviews,payments].every(Array.isArray)) throw new Error('Invalid response. Please refresh.');
      reviews=reviews.map(item=>({...item,status:item.visible===false?'hidden':'visible'}));
      renderCounts();
      await loadBookings();renderOverview();render();for(const d of document.querySelectorAll('dialog'))d._hostRefresh?.(); $('workspace').hidden = false; $('access').hidden = true; $('signout').hidden = false;
      $('session-label').textContent = token ? 'Admin session' : 'Development session';
    } finally { loading = false; $('refresh').disabled = false; }
  }
  const money = paise => Number.isFinite(paise) ? new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2}).format(paise/100) : '—';
  function renderOverview(){
    $('booking-stats').replaceChildren();
    for(const [label,value] of [['All bookings',overview.bookings.total],['Pending requests',overview.bookings.pending],['Upcoming',overview.bookings.upcoming],['Current',overview.bookings.current],['Completed',overview.bookings.completed],['Verified receipts',money(overview.reconciledPaise)]]){
      const card=element('article',undefined,'glass stat');card.append(element('span',label),element('strong',value));$('booking-stats').append(card);
    }
    $('updated').textContent='Updated '+date(overview.generatedAt)+(overview.reportingStart?' · Reporting bookings created since '+date(overview.reportingStart):' · All recorded booking history')+' · Current and completed are based on scheduled booking times. Verified receipts require bank reconciliation.';
  }
  async function loadBookings(){
    const generation=++bookingRequest;
    const data=await (await api('https://zonr-admin.netlify.app/api/admin/bookings?'+new URLSearchParams({page:bookingPage,limit:25,status:bookingStatus,q:bookingQuery}))).json();
    if(generation!==bookingRequest||(!token&&!devKey))return;
    bookingResult=data;
  }
  function renderDirectory(){
    const root=$('directory');root.replaceChildren();
    if(!directory.length)root.append(element('p','No host accounts yet.','empty'));
    for(const host of directory){
      const card=element('article',undefined,'glass review-card');card.append(element('h3',host.name||'Host account'),facts([['Account ID',host.id],['Email',host.email],['Phone',host.phone||'Not provided'],['Joined',date(host.createdAt)],['Parking partners',host.listings.length]]));
      for(const space of host.listings){const box=element('section',undefined,'revision');box.append(element('h4',space.title||'Parking space'),facts([['Listing ID',space.id],['Status',space.status],['Address',space.address],['Capacity',space.capacity],['Contact',space.phone]]));card.append(box);}root.append(card);
    }
  }
  function renderBookings(){
    const root=$('bookings');root.replaceChildren();
    const toolbar=element('div',undefined,'glass toolbar'),searchLabel=element('label','Find a booking','search-label'),search=element('input');search.type='search';search.maxLength=100;search.placeholder='Booking number, customer, host, space or vehicle';search.value=bookingQuery;search.id='booking-search';searchLabel.htmlFor=search.id;searchLabel.append(search);
    const statusLabel=element('label','Booking status'),select=element('select');select.id='booking-status';statusLabel.htmlFor=select.id;
    for(const status of ['all','pending','upcoming','current','completed','cancelled','declined']){const option=element('option',status==='all'?'All bookings':status[0].toUpperCase()+status.slice(1));option.value=status;select.append(option);}select.value=bookingStatus;statusLabel.append(select);toolbar.append(searchLabel,statusLabel);root.append(toolbar);
    async function update(){const focused=document.activeElement===search,caret=search.selectionStart;root.setAttribute('aria-busy','true');try{await loadBookings();if(activeQueue==='bookings'){renderBookings();if(focused){const current=$('booking-search');current.focus();current.setSelectionRange(caret,caret);}}}catch(e){message('error',e.message);}finally{root.removeAttribute('aria-busy');}}
    search.addEventListener('input',()=>{bookingQuery=search.value;bookingPage=1;clearTimeout(searchTimer);searchTimer=setTimeout(update,450);});select.addEventListener('change',()=>{bookingStatus=select.value;bookingPage=1;update();});
    const summary=element('div',undefined,'pagination');summary.append(element('p',`${bookingResult?.total||0} bookings · Page ${bookingPage}`),button('Previous',async()=>{if(bookingPage>1){bookingPage--;await update();}}),button('Next',async()=>{if(bookingPage*25<(bookingResult?.total||0)){bookingPage++;await update();}}));summary.children[1].disabled=bookingPage===1;summary.children[2].disabled=bookingPage*25>=(bookingResult?.total||0);root.append(summary);
    if(!bookingResult?.items.length){root.append(element('p','No bookings match this view. New requests will appear here.','empty'));return;}
    const wrapper=element('div',undefined,'table-scroll'),table=element('table'),head=element('thead'),header=element('tr');for(const label of ['Booking / space','Customer / vehicle','Host','Schedule (IST)','Status','Price / payment','Details'])header.append(element('th',label));head.append(header);table.append(head);const body=element('tbody');
    for(const row of bookingResult.items){
      const tr=element('tr');
      const cell=(main,detail)=>{const td=element('td');td.append(element('strong',main||'—'),element('small',detail||''));tr.append(td);};
      cell(row.spaceName,row.reference||row.id);cell(row.customer?.name||row.customer?.email||'Customer',row.vehicle.plate||row.vehicle.label);cell(row.host.name,row.host.phone);cell(date(row.start),'Until '+date(row.end));cell(row.status,row.bookingStatus==='confirmed'?'Host accepted':'');cell(money(row.total*100),(row.paymentAttempts.length?row.payment.status:'No payment recorded'));
      const td=element('td');td.append(button('View',()=>showBooking(row)));tr.append(td);body.append(tr);
    }table.append(body);wrapper.append(table);root.append(wrapper);
  }
  function showBooking(row){
    document.querySelector('dialog')?.remove();const dialog=element('dialog'),top=element('div',undefined,'card-header');top.append(element('h2','Booking details'),button('Close',()=>dialog.close()));dialog.append(top);
    dialog.append(facts([['Booking number',row.reference||row.id],['Status',row.status],['Parking space',row.spaceName],['Address',row.address],['Customer',row.customer?.name],['Customer email',row.customer?.email],['Customer phone',row.customer?.phone],['Vehicle',row.vehicle.plate||row.vehicle.label],['Vehicle verification',row.vehicle.status],['Host',row.host.name],['Host phone',row.host.phone],['Arrival (IST)',date(row.start)],['Departure (IST)',date(row.end)],['Plan',row.billingUnit],['Quoted price',money(row.total*100)],['Requested',date(row.createdAt)],['Host decision',date(row.decidedAt)]]));
    if(row.charging)dialog.append(element('h3','Separate EV charging bill'),facts([['Status',row.charging.status],['Connector',row.charging.connector],['Start meter (kWh)',row.charging.startWh/1000],['End meter (kWh)',row.charging.endWh==null?'Pending':row.charging.endWh/1000],['Energy (kWh)',row.charging.energyWh==null?'Pending':row.charging.energyWh/1000],['Energy bill',row.charging.amountPaise==null?'Pending':money(row.charging.amountPaise)],['Meter source','Host-entered; customer review required']]));
    if(!row.paymentAttempts.length&&['pending','confirmed'].includes(row.bookingStatus||row.status)&&Date.parse(row.start)>Date.now()){const l=element('label','Service cost for this order (₹)'),i=element('input');i.type='number';i.min='0';i.max='1000';i.step='.01';i.value=((row.platformFeePaise||0)/100).toFixed(2);l.append(i);dialog.append(l,button('Save order platform fee',async()=>{await api('https://zonr-admin.netlify.app/api/admin/bookings/'+row.id+'/fee',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({platformFeePaise:Math.round(Number(i.value)*100)})});dialog.close();await load();message('notice','Order fee saved before payment.');}));}
    dialog.append(facts([['Host-confirmed arrival',date(row.arrival?.at)],['Arrival method',row.arrival?.method||'Not checked in'],['Vehicle notes',row.vehicleLocationSaved?'Saved privately by customer · restricted':'Not saved']]));
    dialog.append(element('h3','Payment history'));
    if(!row.paymentAttempts.length)dialog.append(element('p','No payment has been recorded for this booking.','muted'));
    for(const payment of row.paymentAttempts){const card=element('section',undefined,'revision');card.append(facts([['Payment reference',payment.paymentReference||payment.orderId],['Gateway payment ID',payment.paymentId],['Status',payment.status],['Charges',money(payment.baseAmountPaise??payment.amountPaise)],['Platform fee',money(payment.platformFeePaise??0)],['Amount',money(payment.amountPaise)],['Bank reference',payment.utr],['Created',date(payment.createdAt)],['Reconciliation',payment.reconciliation?.note||payment.reconciliation?.reference||'Not verified']]));if(['reconciled','refunded'].includes(payment.status))card.append(button('View verified receipt',async()=>{const generation=sessionGeneration;const receipt=await(await api('https://zonr-admin.netlify.app/api/admin/bookings/'+row.id+'/receipt?orderId='+encodeURIComponent(payment.orderId))).json();if(!dialog.isConnected||generation!==sessionGeneration)return;const detail=element('section',undefined,'revision');detail.append(element('h4','Original payment receipt'),facts([['Receipt',receipt.number],['Supplier',receipt.supplier.businessName],['Issued',date(receipt.issuedAt)],['Verified amount',money(receipt.amountPaise)],['Transaction status',receipt.transactionStatus],['GST',receipt.enabled?'Applied as recorded':'Not charged']]));for(const line of receipt.lines)detail.append(facts([[line.kind,money(line.inclusivePaise)]]));detail.append(button('Close receipt',()=>detail.remove()));card.append(detail);}));dialog.append(card);}
    dialog.append(element('p','Completed means the scheduled end has passed; it does not confirm a physical checkout. Payment collection and refunds are tracked separately.','fine'));dialog.addEventListener('close',()=>dialog.remove());document.body.append(dialog);dialog.showModal();
  }
  function renderSystem(){
    const root=$('system');root.replaceChildren();if(!systemStatus)return;
    const card=element('article',undefined,'glass review-card');card.append(element('h2','System status'),facts([['Database',systemStatus.database],['Checked',date(systemStatus.generatedAt)],['Server errors · last 15 minutes',systemStatus.recentErrors],['Slow requests · last 15 minutes',systemStatus.recentSlow],['Failed push jobs',systemStatus.failedPush],['Failed recovery emails',systemStatus.failedEmail]]));
    card.append(element('h3','Alerts'));
    if(!systemStatus.alerts.length)card.append(element('p','No alerts in the monitored signals.','muted'));
    for(const alert of systemStatus.alerts)card.append(element('p',alert,'notice error'));
    card.append(element('p','This view monitors database readiness, stored API errors and delivery jobs. Logs contain request references, status and duration; no passwords, tokens, email contents or live location. External uptime paging and managed database backups require separate operator configuration.','fine'));root.append(card);
  }
  $('system-tab').addEventListener('click',()=>{selectQueue('system');});
  async function renderOffers(kind) {
    const credential=token||devKey;
    const root=$(kind);root.replaceChildren(element('p','Loading…'));
    try {
      const rows=await (await api('https://zonr-admin.netlify.app/api/admin/'+kind)).json();
      if(activeQueue!==kind||credential!==(token||devKey))return;
      root.replaceChildren();
      const form=element('form',undefined,'glass review-card');
      form.append(element('h2',kind==='promotions'?'Create a notification':'Create a coupon'));
      const fields={};
      function inputField(key,label,type='text',value=''){const l=element('label',label),i=element('input');i.type=type;i.value=value;i.required=true;l.append(i);form.append(l);fields[key]=i;return i;}
      if(kind==='promotions'){
        inputField('title','Notification title').maxLength=100;
        const l=element('label','Message'),t=element('textarea');t.required=true;t.maxLength=1000;l.append(t);form.append(l);fields.body=t;
        const file=inputField('poster','Poster (optional, JPEG/PNG up to 4 MB)','file');file.required=false;file.accept='image/jpeg,image/png';
      }else{
        const code=inputField('code','Coupon code');code.pattern='[-a-zA-Z0-9]{3,30}';code.maxLength=30;
        const l=element('label','Discount type'),select=element('select');for(const [v,t] of [['fixed','Rupees (₹)'],['percent','Percentage (%)']]){const o=element('option',t);o.value=v;select.append(o);}l.append(select);form.append(l);fields.type=select;
        for(const [key,label,value,min,max] of [['value','Discount value',50,1,1000000],['minSpend','Minimum parking charge (₹)',0,0,1000000],['maxDiscount','Maximum discount (₹)',500,1,1000000],['maxUses','Maximum total uses',100,1,1000000]]){const i=inputField(key,label,'number',value);i.min=min;i.max=max;i.step='1';}
        inputField('expiresAt','Expiry (your local time)','datetime-local');
        form.append(element('p','One use per account. Applies to parking only; charging and platform fees are excluded. Minimum parking payable ₹1. Cancelled requests do not restore a coupon use.','fine'));
      }
      const audienceLabel=element('label','Audience'),audience=element('select');
      for(const [v,t] of [['all','All users'],['selected','Selected users']]){const o=element('option',t);o.value=v;audience.append(o);}audienceLabel.append(audience);form.append(audienceLabel);
      const selected=new Set(),picker=element('section'),search=inputField('recipientSearch','Find users by email or name');search.required=false;search.maxLength=100;const result=element('div');
      let userPage=1;
      async function loadRecipients(){const data=await(await api('https://zonr-admin.netlify.app/api/admin/users?q='+encodeURIComponent(search.value.trim())+'&page='+userPage)).json();if(!form.isConnected||credential!==(token||devKey))return;result.replaceChildren(element('p',data.total+' accounts · '+selected.size+' selected'));
        for(const u of data.items){const label=element('label'),check=element('input');check.type='checkbox';check.checked=selected.has(u.id);check.addEventListener('change',()=>{check.checked?selected.add(u.id):selected.delete(u.id);});label.append(check,document.createTextNode(' '+(u.name||'Unnamed user')+' · '+(u.email||u.phone||u.id)));result.append(label);}
        if(userPage>1)result.append(button('Previous users',async()=>{userPage--;await loadRecipients();}));if(userPage*data.limit<data.total)result.append(button('More users',async()=>{userPage++;await loadRecipients();}));}
      const searchButton=button('Search users',async()=>{userPage=1;await loadRecipients();});
      picker.append(searchButton,result);form.append(picker);function visibility(){picker.hidden=audience.value!=='selected';search.parentElement.hidden=picker.hidden;if(!picker.hidden)loadRecipients().catch(e=>message('error',e.message));}audience.addEventListener('change',visibility);visibility();
      if(kind==='promotions')form.append(element('p','Promotional messages go only to users who enabled Offers and promotions. Save a draft, review it, then send. Delivery depends on phone permissions and connectivity.','fine'));
      const submit=element('button',kind==='promotions'?'Save notification draft':'Create coupon');submit.type='submit';form.append(submit);
      form.addEventListener('submit',e=>{e.preventDefault();perform(submit,async()=>{const data={audience:audience.value,recipients:[...selected]};
        if(kind==='promotions'){data.title=fields.title.value;data.body=fields.body.value;const file=fields.poster.files[0];if(file){if(file.size>4*1024*1024)throw Error('Poster must be no larger than 4 MB');data.poster=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=()=>reject(Error('Could not read poster'));r.readAsDataURL(file);});}}
        else{for(const k of ['code','type'])data[k]=fields[k].value;for(const k of ['value','minSpend','maxDiscount','maxUses'])data[k]=Number(fields[k].value);data.expiresAt=new Date(fields.expiresAt.value).toISOString();}
        await api('https://zonr-admin.netlify.app/api/admin/'+kind,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});await renderOffers(kind);message('notice',kind==='promotions'?'Draft saved. Review before sending.':'Coupon created. Share its code with eligible users.');
      });});root.append(form);
      for(const row of rows){const card=element('article',undefined,'glass review-card');card.append(element('h3',row.title||row.code));
        if(kind==='promotions'){if(row.hasPoster)card.append(button('View poster',async node=>{await photos(card,[['https://zonr-admin.netlify.app/api/admin/promotions/'+row.id+'/poster','Notification poster']]);node.remove();}));card.append(element('p',row.body),facts([['Audience',row.audience==='all'?'All opted-in users':row.recipients.length+' selected users (opt-in required)'],['Status',row.status],['Notifications created',row.delivered||0],['Accounts processed',row.processed||0],['Poster',row.hasPoster?'Attached':'None']]));if(row.status==='draft')card.append(button('Send notification',async()=>{if(!window.confirm('Send this promotion to eligible users? This cannot be recalled.'))return;await api('https://zonr-admin.netlify.app/api/admin/promotions/'+row.id+'/send',{method:'POST'});await renderOffers(kind);message('notice','Delivery queued. Refresh to see progress.');},'success-action'));}
        else{card.append(button('Usage and past orders',()=>couponUsage(row.code)));card.append(facts([['Discount',row.type==='fixed'?'₹'+row.value:row.value+'%'],['Maximum discount','₹'+row.maxDiscount],['Minimum parking','₹'+row.minSpend],['Expiry',date(row.expiresAt)],['Audience',row.audience==='all'?'All users':row.recipients.length+' selected users'],['Maximum uses',row.maxUses],['Status',row.active?'Active':'Disabled']]));if(row.active)card.append(button('Disable coupon',async()=>{if(!window.confirm('Disable this coupon for future requests?'))return;await api('https://zonr-admin.netlify.app/api/admin/coupons/'+encodeURIComponent(row.code)+'/disable',{method:'POST'});await renderOffers(kind);},'danger'));}root.append(card);
      }
    }catch(e){if(activeQueue===kind&&credential===(token||devKey))root.replaceChildren(element('p',e.message,'notice error'),button('Retry',()=>renderOffers(kind)));}
  }
  for(const kind of ['promotions','coupons','users','deletions','posters','referrals','assistant','tax','cash','earnings'])$(kind+'-tab').addEventListener('click',()=>selectQueue(kind));
  async function renderDeletions(){
    const root=$('deletions'),credential=token||devKey;
    root.replaceChildren(element('p','Loading user deletion requests…','muted'));
    try{
      const data=await(await api('https://zonr-admin.netlify.app/api/admin/deletion-requests')).json();
      if(activeQueue!=='deletions'||credential!==(token||devKey))return;
      root.replaceChildren();
      const rows=data.requests||[];
      if(!rows.length){root.append(element('p','No user data deletion requests yet.','muted'));return;}
      for(const r of rows){
        const c=element('article',undefined,'glass review-card');
        const daysLeft=r.status==='pending'?Math.max(0,Math.ceil((Date.parse(r.scheduledDeleteAt)-Date.now())/(24*60*60*1000))):0;
        c.append(facts([
          ['Status',r.status==='deleted'?'Deleted permanently':r.status==='cancelled'?'Cancelled':'Pending (within 30 days)'],
          ['User name',r.userName||'—'],
          ['Email',r.email||'—'],
          ['Phone',r.phone||'—'],
          ['User ID',r.userId||'—'],
          ['Reason',r.reason||'—'],
          ['Requested at',date(r.requestedAt)],
          ['30-day deadline',date(r.scheduledDeleteAt)+(r.status==='pending'?' ('+daysLeft+' days left)':'')],
          ['Deleted at',r.deletedAt?date(r.deletedAt):'—']
        ]));
        if(r.status==='pending'){
          const actions=element('div',undefined,'actions');
          const delBtn=button('Delete User Data',()=>{
            perform(delBtn,async()=>{
              await api('https://zonr-admin.netlify.app/api/admin/deletion-requests/'+encodeURIComponent(r.id)+'/delete',{method:'POST'});
              message('notice','User data permanently deleted.');
              await renderDeletions();
            });
          });
          const cancelBtn=button('Cancel Request',()=>{
            perform(cancelBtn,async()=>{
              await api('https://zonr-admin.netlify.app/api/admin/deletion-requests/'+encodeURIComponent(r.id)+'/cancel',{method:'POST'});
              message('notice','Deletion request cancelled.');
              await renderDeletions();
            });
          });
          actions.append(delBtn,cancelBtn);
          c.append(actions);
        }
        root.append(c);
      }
    }catch(error){root.replaceChildren(element('p',error.message,'notice error'));}
  }

  function modal(title){const d=element('dialog'),close=button('Close',()=>{d.close();d.remove();});d.append(element('h2',title),close);document.body.append(d);d.showModal();d.addEventListener('cancel',()=>d.remove());return d;}
  async function couponUsage(code,page=1,d=null){d=d||modal('Coupon usage · '+code);const body=element('section');d.querySelector('section')?.remove();d.append(body);const r=await(await api('https://zonr-admin.netlify.app/api/admin/coupons/'+encodeURIComponent(code)+'/history?page='+page)).json();if(!d.isConnected)return;body.append(facts([['Orders using coupon',r.total],['Unused allocations',r.remaining],['Expired',r.expired?'Yes':'No'],['State',r.state]]));if(r.recipients?.length){body.append(element('h3','Selected recipients'));for(const u of r.recipients)body.append(element('p',(u.name||u.email||u.id)+' · '+(u.used?'Used':'Not used')));}for(const b of r.items){const c=element('article',undefined,'revision');c.append(facts([['Customer',b.customerName||b.customerEmail||b.customerId],['Email',b.customerEmail],['Booking',b.reference||b.bookingId],['Status',b.status],['Payment',b.paymentStatus],['Discount','₹'+b.discount],['Order date',date(b.createdAt)]]));body.append(c);}if(page>1)body.append(button('Previous',()=>couponUsage(code,page-1,d)));if(page*50<r.total)body.append(button('Next',()=>couponUsage(code,page+1,d)));}
  async function userDetails(id,page=1,d=null){d=d||modal('User account');const body=element('section');d.querySelector('section')?.remove();d.append(body);const u=await(await api('https://zonr-admin.netlify.app/api/admin/users/'+id+'?page='+page)).json();if(!d.isConnected)return;body.append(facts([['Name',u.name],['Email',u.email],['Phone',u.phone],['Joined',date(u.joinedAt)],['Signed-in download requests',u.downloadRequests??0],['Customer rating',u.ratings.customer.average+' / 5 · '+u.ratings.customer.count+' reviews'],['Host rating',u.ratings.host.average+' / 5 · '+u.ratings.host.count+' reviews'],['Referral code',u.referralCode],['Referred by',u.referredBy],['Total orders',u.orderCount]]));body.append(button('View financial report',()=>{const report=modal('User financial report');const panel=element('section');report.append(panel);financialPanel(panel,id);}));if(u.photoUrl)await photos(body,[[u.photoUrl,'Profile photo']]);for(const [name,rows] of [['Orders',u.orders],['Vehicles',u.vehicles],['Listings',u.listings],['Support requests',u.support],['Administrative audit (account and records on this page)',u.audit||[]],['Referral rewards',u.referralRewards||[]]]){const group=element('details',undefined,'account-record-group');group.append(element('summary',name+' · '+rows.length));body.append(group);for(const row of rows){const c=element('article',undefined,'revision');c.append(facts(Object.entries(row).filter(([,v])=>v!==null).map(([k,v])=>[k,k.endsWith('At')?date(v):typeof v==='object'?JSON.stringify(v):v])));group.append(c);}}if(page>1)body.append(button('Previous orders',()=>userDetails(id,page-1,d)));if(page*50<Math.max(u.orderCount,...Object.values(u.recordCounts||{})))body.append(button('More user records',()=>userDetails(id,page+1,d)));}
  async function renderCommunity(kind,page=1,q=''){
    const root=$(kind),credential=token||devKey;root.replaceChildren(element('p','Loading…'));
    try{
      const data=await(await api('https://zonr-admin.netlify.app/api/admin/'+kind+(['users','referrals'].includes(kind)?'?page='+page+'&q='+encodeURIComponent(q):''))).json();if(activeQueue!==kind||credential!==(token||devKey))return;root.replaceChildren();
      if(kind==='users'){
        root.append(element('h2','Users · '+data.total),facts([['Registered members',data.registeredUsers??data.total],['APK download requests',data.downloadRequests??0]]),element('p','Download requests are clicks, not verified installations or unique people. Anonymous visitors are not identified. Refresh to update counts.'));const search=element('input');search.placeholder='Name, email or phone';search.value=q;const form=element('form');form.append(search,element('button','Search'));form.addEventListener('submit',e=>{e.preventDefault();renderCommunity(kind,1,search.value.trim());});root.append(form);
        for(const u of data.items){const c=element('article',undefined,'glass review-card');c.append(element('h3',u.name||'Unnamed user'),facts([['Email',u.email],['Phone',u.phone],['Joined',date(u.joinedAt)],['Signed-in download requests',u.downloadRequests??0]]),button('View account and orders',()=>userDetails(u.id)));root.append(c);}if(page>1)root.append(button('Previous',()=>renderCommunity(kind,page-1,q)));if(page*data.limit<data.total)root.append(button('More users',()=>renderCommunity(kind,page+1,q)));
      }else if(kind==='posters'){
        root.append(element('h2','Home posters'),element('p','Shown once per signed-in account. A poster is separate from promotional phone notifications.'));
        const f=element('form',undefined,'glass review-card');function field(label,type){const l=element('label',label),i=element('input');i.type=type;i.required=true;l.append(i);f.append(l);return i;}const title=field('Title','text');title.maxLength=100;const starts=field('Start (optional, otherwise immediately)','datetime-local');starts.required=false;const expiry=field('Expiry','datetime-local'),image=field('Poster image','file');image.accept='image/jpeg,image/png';const preview=element('img');preview.alt='Poster preview';preview.style.cssText='display:none;max-width:100%;max-height:320px;object-fit:contain';image.addEventListener('change',()=>{const file=image.files[0];preview.style.display='none';preview.removeAttribute('src');if(!file||file.size>4*1024*1024||!['image/jpeg','image/png'].includes(file.type))return;const localUrl=URL.createObjectURL(file);preview.onload=()=>URL.revokeObjectURL(localUrl);preview.onerror=()=>URL.revokeObjectURL(localUrl);preview.src=localUrl;preview.style.display='block';});f.append(preview);const submit=element('button','Create poster');f.append(submit);f.addEventListener('submit',e=>{e.preventDefault();perform(submit,async()=>{const file=image.files[0];if(!file||file.size>4*1024*1024)throw Error('Choose an image up to 4 MB');const poster=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(file);});await api('https://zonr-admin.netlify.app/api/admin/posters',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:title.value,startsAt:starts.value?new Date(starts.value).toISOString():null,expiresAt:new Date(expiry.value).toISOString(),image:poster})});await renderCommunity(kind);});});root.append(f);
        for(const row of data){const c=element('article',undefined,'glass review-card');c.append(element('h3',row.title),facts([['Starts',date(row.startsAt)],['Expires',date(row.expiresAt)],['State',!row.active?'Disabled':Date.parse(row.expiresAt)<=Date.now()?'Expired':Date.parse(row.startsAt)>Date.now()?'Scheduled':'Active'],['Display claims',row.impressions],['Dismissals',row.dismissals]]));c.append(button('Preview image',async()=>{const d=modal('Poster preview · '+row.title);await photos(d,[['https://zonr-admin.netlify.app/api/admin/posters/'+row.id+'/image',row.title]]);}));if(row.active)c.append(button('Disable',async()=>{await api('https://zonr-admin.netlify.app/api/admin/posters/'+row.id+'/disable',{method:'POST'});await renderCommunity(kind);}));root.append(c);}
      }else{
        root.append(element('h2','Referral program'),element('p','Visits and APK download requests are traffic counts, not verified installs or unique people. Rewards require distinct referred accounts with a completed, bank-reconciled booking.'));
        const settings=data.settings,f=element('form',undefined,'glass review-card'),fields={};for(const [k,label] of [['threshold','Distinct completed customers per reward'],['value','Fixed reward (₹)'],['maxDiscount','Maximum reward discount (₹)']]){const l=element('label',label),i=element('input');i.type='number';i.min=1;i.required=true;i.value=settings[k];fields[k]=i;l.append(i);f.append(l);}const type=element('select');for(const [v,t] of [['fixed','Fixed discount'],['free','Free parking up to maximum reward']]){const o=element('option',t);o.value=v;type.append(o);}type.value=settings.type;f.append(type);const enabled=element('input');enabled.type='checkbox';enabled.checked=settings.enabled;const l=element('label','Enable rewards');l.prepend(enabled);f.append(l);const save=element('button','Save reward settings');f.append(save);f.addEventListener('submit',e=>{e.preventDefault();perform(save,async()=>{await api('https://zonr-admin.netlify.app/api/admin/referrals',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:enabled.checked,type:type.value,...Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,Number(v.value)]))})});await renderCommunity(kind);});});root.append(f);for(const r of data.items){const c=element('article',undefined,'glass review-card');c.append(facts([['User',r.name||r.email],['Code',r.code],['Signups',r.signups],['Qualifying customers',r.qualifiedBookings],['Rewards issued',r.rewards],['Link visits',r.visits],['Download requests',r.downloads]]));root.append(c);}if(page>1)root.append(button('Previous referrers',()=>renderCommunity(kind,page-1)));if(page*data.limit<data.total)root.append(button('More referrers',()=>renderCommunity(kind,page+1)));
      }
    }catch(e){if(activeQueue===kind&&credential===(token||devKey))root.replaceChildren(element('p',e.message,'notice error'),button('Retry',()=>renderCommunity(kind,page,q)));}
  }

  async function editListing(item){const d=modal('Edit listing · '+(item.title||item.name)),f=element('form'),fields={};function field(k,label,type,value){const l=element('label',label),i=element('input');i.type=type;i.value=value??'';l.append(i);f.append(l);fields[k]=i;return i;}
    for(const [k,label] of [['title','Public parking name'],['name','Host name'],['phone','Contact phone'],['address','Address'],['hours','Opening hours (e.g. 00:00-23:59)']])field(k,label,'text',item[k]);
    field('description','Public description (optional)','text',item.description||'').maxLength=2000;
    field('capacity','Parking capacity','number',item.capacity);field('latitude','Entrance latitude','number',item.entrance?.latitude).step='any';field('longitude','Entrance longitude','number',item.entrance?.longitude).step='any';field('fee','Platform fee per booking (₹)','number',(item.platformFeePaise||0)/100).step='.01';
    for(const u of ['hourly','daily','weekly','monthly'])field(u,u+' price (₹, blank to disable)','number',item.rates?.[u]);
    for(const [k,label] of [['covered','Overhead roof / top cover'],['ev','EV charging enabled']]){const l=element('label',label),i=element('input');i.type='checkbox';i.checked=item[k]===true;l.prepend(i);f.append(l);fields[k]=i;}
    function select(k,label,options,value){const l=element('label',label),i=element('select');for(const [v,t] of options){const o=element('option',t);o.value=v;i.append(o);}i.value=value;l.append(i);f.append(l);fields[k]=i;}
    select('cctv','CCTV',[['unspecified','Not specified'],['yes','Yes'],['no','No']],item.cctv||'unspecified');select('setting','Setting',[['unspecified','Not specified'],['indoor','Indoor'],['outdoor','Outdoor']],item.setting||'unspecified');for(const k of ['gated','sideCover'])select(k,k==='gated'?'Gated entrance':'Side cover',[['','Not specified'],['true','Yes'],['false','No']],item[k]==null?'':String(item[k]));
    select('vehicleTypes','Vehicles accepted',[['car','Cars'],['bike','Bikes'],['both','Cars and bikes']],item.vehicleTypes?.length===2?'both':item.vehicleTypes?.[0]||'car');
    const chargerSection=element('section'),chargerRows=[];
    chargerSection.append(element('h3','EV chargers'),element('p','Customer charging price is separate from the host electricity tariff. Metered kWh determines the bill.'));
    function addCharger(c={}){
      if(chargerRows.length>=12)return;
      const box=element('fieldset'),row={box,fields:{}};
      box.append(element('legend','Charging point'));
      function input(k,label,type,value){const l=element('label',label),i=element('input');i.type=type;i.value=value??'';if(type==='number'){i.min='0';i.step='any';}row.fields[k]=i;l.append(i);box.append(l);return i;}
      function choice(k,label,options,value){const l=element('label',label),i=element('select');for(const [v,t]of options){const o=element('option',t);o.value=v;i.append(o);}i.value=value;row.fields[k]=i;l.append(i);box.append(l);}
      choice('vehicleType','Supported vehicles',[['car','Cars'],['bike','Bikes'],['both','Cars and bikes · shared ports']],c.vehicleType||'car');
      choice('connector','Connector',[['ccs2','CCS2'],['type2','Type 2 AC'],['chademo','CHAdeMO'],['bharat_dc001','Bharat DC-001'],['socket_16a','16A socket'],['iec60309','IEC 60309'],['manufacturer','Manufacturer-specific']],c.connector||'type2');
      input('powerKw','Power (kW)','number',c.powerKw);input('ports','Ports','number',c.ports??1).step='1';
      input('price','Customer price per kWh (₹)','number',c.pricePaisePerKwh==null?'':c.pricePaisePerKwh/100).step='.01';
      input('cost','Host electricity cost per kWh (₹, optional)','number',c.electricityCostPaisePerKwh==null?'':c.electricityCostPaisePerKwh/100).step='.01';
      input('provider','Electricity provider / tariff plan (optional)','text',c.tariffProvider).maxLength=120;
      input('date','Tariff effective date (optional)','date',c.tariffDate);
      input('notes','Connector / cable instructions','text',c.notes||'').maxLength=300;
      box.append(button('Remove charging point',()=>{chargerRows.splice(chargerRows.indexOf(row),1);box.remove();}));chargerRows.push(row);chargerSection.append(box);
    }
    for(const c of item.chargers||[])addCharger(c);
    chargerSection.append(button('Add charging point',()=>addCharger()));
    chargerSection.hidden=!fields.ev.checked;fields.ev.addEventListener('change',()=>{chargerSection.hidden=!fields.ev.checked;});f.append(chargerSection);
    function chargerData(){return chargerRows.map(({fields:c})=>({vehicleType:c.vehicleType.value,connector:c.connector.value,powerKw:Number(c.powerKw.value),ports:Number(c.ports.value),pricePaisePerKwh:Math.round(Number(c.price.value)*100),notes:c.notes.value,...(c.cost.value?{electricityCostPaisePerKwh:Math.round(Number(c.cost.value)*100)}:{}),...(c.provider.value.trim()?{tariffProvider:c.provider.value.trim()}:{}),...(c.date.value?{tariffDate:c.date.value}:{})}));}

    await photos(f,Array.from({length:item.photoCount||0},(_,i)=>['https://zonr-admin.netlify.app/api/hosts/'+item.id+'/photos/space?index='+i,'Parking photo '+(i+1)]));const photo=field('photoIndexes','Public photo numbers in display order (e.g. 2,1,3)','text','');photo.placeholder='Blank keeps current photo selection';
    const save=element('button','Save listing changes');f.append(save);f.addEventListener('submit',e=>{e.preventDefault();perform(save,async()=>{const body={};for(const k of ['title','name','phone','address','hours','description'])body[k]=fields[k].value;body.capacity=Number(fields.capacity.value);body.latitude=Number(fields.latitude.value);body.longitude=Number(fields.longitude.value);body.platformFeePaise=Math.round(Number(fields.fee.value)*100);body.rates=Object.fromEntries(['hourly','daily','weekly','monthly'].filter(k=>fields[k].value.trim()).map(k=>[k,Number(fields[k].value)]));body.covered=fields.covered.checked;body.ev=fields.ev.checked;body.cctv=fields.cctv.value;body.setting=fields.setting.value;for(const k of ['gated','sideCover'])body[k]=fields[k].value===''?null:fields[k].value==='true';body.vehicleTypes=fields.vehicleTypes.value==='both'?['car','bike']:[fields.vehicleTypes.value];body.chargers=body.ev?chargerData():[];if(photo.value.trim())body.photoIndexes=photo.value.split(',').map(v=>Number(v.trim())-1);await api('https://zonr-admin.netlify.app/api/admin/hosts/'+item.id+'/edit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});d.close();d.remove();await load();message('notice','Listing updated. Existing order prices are retained.');});});d.append(f);
  }

  async function payoutQueue(page=1,d=null){d=d||modal('Host payouts · scanned arrivals');const body=element('section');d.querySelector('section')?.remove();d.append(body);body.append(button('Refresh payout queue',()=>payoutQueue(page,d)));const r=await(await api('https://zonr-admin.netlify.app/api/admin/host-payouts?page='+page)).json();if(!d.isConnected)return;body.append(element('p','A verified customer payment and host QR scan are required. Platform fees are excluded. Complete the bank/UPI transfer independently, then record its receipt here. This screen does not automatically move money.'));if(!r.items.length)body.append(element('p','No payable scanned arrivals yet.'));for(const row of r.items){const c=element('article',undefined,'revision');c.append(facts([['Booking',row.reference],['Parking',row.spaceName],['Host',row.hostName],['Host account',row.hostOwnerId],['Customer payment',row.customerPaymentStatus],['Refund review',row.refundReview?'Yes · verify separately':'None'],['Parking collected',money(row.parkingAmountPaise)],['Platform fee (excluded)',money(row.platformFeePaise)],['EV bill',money(row.chargingAmountPaise)],['Arrival confirmed',date(row.arrivedAt)],['Charge',row.kind],['Host amount',money(row.transfer?.amountPaise??row.amountPaise)],['Recipient details',row.payoutDetailsSubmitted?'Submitted':'Host must add payout details'],['Transfer',row.transfer?'Recorded paid':'Awaiting transfer']]));if(row.transfer)c.append(facts([['Outgoing bank reference',row.transfer.utr],['Recorded',date(row.transfer.at)],['Evidence',row.transfer.note]]));if(row.transfer){const past=element('div');c.append(button('View original transfer recipient',async()=>{const p=await(await api('https://zonr-admin.netlify.app/api/admin/bookings/'+row.bookingId+'/host-transfer/'+row.kind+'/recipient',{method:'POST'})).json();past.replaceChildren(facts(Object.entries(p.details)),button('Hide original recipient',()=>past.replaceChildren()));setTimeout(()=>past.replaceChildren(),60000);}),past);}if(row.eligible){const detail=element('div');c.append(button('View host bank / UPI details',async()=>{const p=await(await api('https://zonr-admin.netlify.app/api/admin/hosts/'+row.hostId+'/payout',{method:'POST'})).json();const transferLink=element('a','Open host UPI transfer','secondary');transferLink.href='upi://pay?'+new URLSearchParams({pa:p.details.upi,pn:p.details.accountName,am:(row.amountPaise/100).toFixed(2),cu:'INR',tn:'ZONR host '+row.reference});detail.replaceChildren(facts(Object.entries(p.details)),element('p','Authorize the transfer in your bank/UPI app, then record its receipt below. A desktop browser may need a separate bank app.'),transferLink,button('Hide bank details',()=>detail.replaceChildren()));setTimeout(()=>detail.replaceChildren(),60000);}),detail);c.append(button('Record completed host transfer',async()=>{const utr=window.prompt('Outgoing bank / UPI reference (8–35 letters/digits) after completing the host transfer:');if(utr===null)return;const note=window.prompt('Transfer receipt evidence (10–500 characters):');if(note===null)return;if(!window.confirm('I independently completed and verified the '+money(row.amountPaise)+' transfer to this host. Record this outgoing receipt?'))return;await api('https://zonr-admin.netlify.app/api/admin/bookings/'+row.bookingId+'/host-transfer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:row.kind,amountPaise:row.amountPaise,recipientVersion:row.recipientVersion,utr:utr.trim().toUpperCase(),note:note.trim()})});await payoutQueue(page,d);},'success-action'));}body.append(c);}if(page>1)body.append(button('Previous arrivals',()=>payoutQueue(page-1,d)));if(page*r.limit<r.total)body.append(button('More arrivals',()=>payoutQueue(page+1,d)));}
  function reviewTargets(){for(const n of document.querySelectorAll('[data-review-at]')){const elapsed=Math.max(0,Math.floor((Date.now()-Number(n.dataset.reviewAt))/1000));n.textContent=elapsed<180?'Manual bank review · '+(180-elapsed)+'s target remaining':'Review target passed · '+elapsed+'s waiting. Payment remains unverified.';}}
  setInterval(reviewTargets,1000);

  async function renderFeature(kind){
    const root=$(kind),generation=sessionGeneration,credential=token||devKey;
    root.replaceChildren(element('p','Loading settings…'));
    try{
      const data=await(await api('https://zonr-admin.netlify.app/api/admin/'+kind)).json();if(generation!==sessionGeneration||activeQueue!==kind||credential!==(token||devKey))return;
      root.replaceChildren();const config=data.config,form=element('form',undefined,'glass review-card'),fields={};
      form.append(element('h2',kind==='assistant'?'ZONR AI Assistant':'GST and receipt settings'));
      form.append(element('p',kind==='assistant'?'Structured English search. No external LLM provider is connected; no conversation or audio is retained by this search endpoint.':data.notice));
      function field(key,label,value,type='text'){const l=element('label',label),input=element('input');input.type=type;if(type==='checkbox')input.checked=value;else input.value=value??'';if(type==='text')input.maxLength=500;l.append(input);form.append(l);fields[key]=input;return input;}
      field('enabled',kind==='assistant'?'Enable assistant':'Enable GST collection',config.enabled,'checkbox');
      if(kind==='assistant'){
        for(const [key,label] of [['maxResults','Maximum results (1–25)'],['requestsPerMinute','Requests per account / minute (1–30)']])field(key,label,config[key],'number');
        for(const v of ['car','bike'])field('vehicle-'+v,'Allow '+v,config.vehicles.includes(v),'checkbox');
        for(const v of ['search','compare','help','history'])field('capability-'+v,'Allow '+v,config.capabilities.includes(v),'checkbox');
        for(const v of ['location','budget','distance','covered','cctv','gated','rating','charging'])field('criterion-'+v,'Allow search criterion: '+v,(config.criteria||['location','budget','distance','covered','cctv','gated','rating','charging']).includes(v),'checkbox');
        form.append(facts([['Engine',data.engine],['Provider configured',data.providerConfigured?'Yes':'No'],['Requests recorded',data.stats.requests??'No requests recorded'],['Errors recorded',data.stats.errors??'No error counter recorded'],['Last request',data.stats.lastRequestAt?date(data.stats.lastRequestAt):'None']]));
      }else{
        fields.enabled.disabled=!data.collectionReady;
        const logoLabel=element('label','Receipt logo (PNG/JPEG, up to 500 KB)'),logoFile=element('input');logoFile.type='file';logoFile.accept='image/png,image/jpeg';logoLabel.append(logoFile);form.append(logoLabel);
        const logoPreview=element('img');logoPreview.alt='Company receipt logo';logoPreview.style.cssText='width:72px;height:72px;object-fit:contain;display:none';
        if(config.receiptLogo){const bytes=Uint8Array.from(atob(config.receiptLogo.split(',')[1]),c=>c.charCodeAt(0)),url=URL.createObjectURL(new Blob([bytes],{type:'image/png'}));logoPreview.src=url;logoPreview.style.display='block';logoPreview.onload=()=>URL.revokeObjectURL(url);}form.append(logoPreview);
        form.append(button('Upload receipt logo',async()=>{const file=logoFile.files[0];if(!file||file.size>500*1024||!['image/png','image/jpeg'].includes(file.type))throw Error('Choose a PNG or JPEG up to 500 KB');const image=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=()=>reject(Error('Could not read logo'));r.readAsDataURL(file);});await api('https://zonr-admin.netlify.app/api/admin/tax/receipt-logo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({image})});message('notice','Receipt logo saved');await renderFeature(kind);}));
        if(config.receiptLogo)form.append(button('Remove receipt logo',async()=>{await api('https://zonr-admin.netlify.app/api/admin/tax/receipt-logo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({clear:true})});await renderFeature(kind);}));

        for(const [key,label] of [['businessName','Business name'],['address','Registered business address'],['gstin','GSTIN (leave empty while unregistered)'],['supplierState','Registered state code'],['effectiveFrom','Effective date (ISO timestamp)']])field(key,label,config[key]);
        for(const key of ['parking','platform','charging']){const input=field('rate-'+key,(key==='platform'?'Service cost':key)+' GST rate (%)',config.rates[key]/100,'number');input.min='0';input.max='28';input.step='.02';if(key!=='platform'){input.value=0;input.disabled=true;}}
        field('professionalConfirmed','Treatment reviewed by your tax professional',config.professionalConfirmed,'checkbox');
        form.append(element('p','GST applies only to service cost, not parking charges. Intra-state rates split into CGST and SGST / UTGST; inter-state uses IGST, never all three together. Existing receipts and payment orders retain their snapshots. This draft cannot activate GST while business requirements remain unverified.'));
      }
      const save=element('button','Save settings');save.type='submit';form.append(save);
      form.addEventListener('submit',e=>{e.preventDefault();perform(save,async()=>{
        const body=kind==='assistant'?{enabled:fields.enabled.checked,maxResults:Number(fields.maxResults.value),requestsPerMinute:Number(fields.requestsPerMinute.value),vehicles:['car','bike'].filter(v=>fields['vehicle-'+v].checked),capabilities:['search','compare','help','history'].filter(v=>fields['capability-'+v].checked),criteria:['location','budget','distance','covered','cctv','gated','rating','charging'].filter(v=>fields['criterion-'+v].checked)}:
          {enabled:fields.enabled.checked,businessName:fields.businessName.value,address:fields.address.value,gstin:fields.gstin.value,supplierState:fields.supplierState.value,effectiveFrom:fields.effectiveFrom.value||null,professionalConfirmed:fields.professionalConfirmed.checked,rates:Object.fromEntries(['parking','platform','charging'].map(k=>[k,Math.round(Number(fields['rate-'+k].value)*100)]))};
        await api('https://zonr-admin.netlify.app/api/admin/'+kind,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        if(generation===sessionGeneration&&activeQueue===kind)await renderFeature(kind);
      });});root.append(form);
    }catch(e){if(generation===sessionGeneration&&activeQueue===kind)root.replaceChildren(element('p',e.message,'notice error'),button('Retry',()=>renderFeature(kind)));}
  }
  async function cashDetail(id,root,page=1){
    root.replaceChildren(element('p','Loading cash ledger…'));
    try{
      const d=await(await api('https://zonr-admin.netlify.app/api/admin/cash/'+id+'?page='+page)).json();if(!root.isConnected)return;root.replaceChildren();
      root.append(facts([['Service cost outstanding · all periods',money(d.outstandingPaise)],['Unreported service cost',money(d.reportablePaise)],['Host cash earnings · all periods',money(d.hostCashEarningsPaise)],['Settlement schedule',d.period]]),element('p','A report is not proof of payment. Verify the receiving bank statement before verification. Reset settles only that verified report’s original bookings; later dues and historical records remain.'));
      for(const r of d.reports){const card=element('article',undefined,'revision');card.append(facts([['Report',r.reference],['Status',r.status],['Amount',money(r.amountPaise)],['Bank reference',r.utr],['Reported',date(r.reportedAt)],['Bookings covered',r.bookingIds.length]]));
        if(r.status==='reported')for(const action of ['verify','reject'])card.append(button(action==='verify'?'Verify bank receipt':'Reject report',async()=>{const note=window.prompt('Bank-review evidence (10–500 characters):');if(note===null)return;if(action==='verify'&&!window.confirm('I checked the bank statement: '+money(r.amountPaise)+' with reference '+r.utr+' was received. Verify?'))return;await api('https://zonr-admin.netlify.app/api/admin/cash/'+id+'/'+r.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,amountPaise:r.amountPaise,utr:r.utr,note})});await cashDetail(id,root);}));
        if(r.status==='verified')card.append(button('Reset verified covered balance',async()=>{if(!window.confirm('Settle only '+money(r.amountPaise)+' covered by '+r.reference+'? Newer dues remain outstanding.'))return;await api('https://zonr-admin.netlify.app/api/admin/cash/'+id+'/'+r.id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'reset'})});await cashDetail(id,root);}));root.append(card);
      }
      root.append(element('h3','Cash bookings · page '+d.page+' · '+d.bookingCount+' total'));for(const b of d.bookings){const card=element('details',undefined,'revision');card.append(element('summary',b.reference+' · '+b.spaceName+' · '+money(b.cash.amountPaise)),facts([['Customer',b.customer?.name],['Customer contact',b.customer?.phone||b.customer?.email],['Arrival',date(b.start)],['Departure',date(b.end)],['Booking status',b.status],['Cash status',b.cash.status],['Host earnings',money(b.cash.hostEarnedPaise)],['Service cost',money(b.cash.serviceCostPaise)],['Weekly due',date(b.cash.dueAt)],['Settled',b.cash.settledAt?date(b.cash.settledAt):'Outstanding / not yet collected']]));root.append(card);}
      if(page>1)root.append(button('Previous cash bookings',()=>cashDetail(id,root,page-1)));if(page*d.limit<d.bookingCount)root.append(button('More cash bookings',()=>cashDetail(id,root,page+1)));
    }catch(e){root.replaceChildren(element('p',e.message));root.append(button('Retry',()=>cashDetail(id,root)));}
  }
  async function renderCashDirectory(kind,page=1){
    const root=$(kind),credential=token||devKey;root.replaceChildren(element('p','Loading…'));
    try{const d=await(await api('https://zonr-admin.netlify.app/api/admin/'+(kind==='cash'?'cash':'earnings')+'?page='+page)).json();if(activeQueue!==kind||credential!==(token||devKey))return;root.replaceChildren(element('h2',kind==='cash'?'Cash settlements':'User earnings · hosts'));
      if(kind==='earnings')root.append(button('Start fresh admin reporting period',async()=>{if(!window.confirm('Start reporting from now? Historical bookings remain in the app, and outstanding cash/payout liabilities remain accessible. No records are deleted.'))return;await api('https://zonr-admin.netlify.app/api/admin/reporting-period',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({confirm:'START_FRESH_ADMIN_PERIOD'})});await load();message('notice','Fresh admin reporting period started. Records and outstanding balances preserved.');}));
      for(const u of d.items){const card=element('article',undefined,'glass review-card');card.append(element('h3',u.host?.name||'Host'),facts([['Email',u.host?.email],['Phone',u.host?.phone]]));const body=element('section');card.append(button(kind==='cash'?'View cash collections and settlements':'View earnings',async()=>{if(kind==='cash')await cashDetail(u.id,body);else{await financialPanel(body,u.id);body.append(element('h3','Cash collections and obligations'));const cash=element('section');body.append(cash);await cashDetail(u.id,cash);}}),body);root.append(card);}
      if(!d.items.length)root.append(element('p','No records yet.'));if(page>1)root.append(button('Previous',()=>renderCashDirectory(kind,page-1)));if(page*25<d.total)root.append(button('More hosts',()=>renderCashDirectory(kind,page+1)));
    }catch(e){message('error',e.message);}
  }
  function selectQueue(name){activeQueue=name;$('filter').value='all';$('search').value='';render();}
  $('bookings-tab').addEventListener('click',()=>{selectQueue('bookings');});
  $('directory-tab').addEventListener('click',()=>{selectQueue('directory');});
  setInterval(()=>{if((token||devKey)&&!loading&&!document.hidden&&!document.querySelector('dialog')&&!['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName))load().catch(e=>message('error',e.message));},15000);
  $('signin').addEventListener('submit', event => {
    event.preventDefault(); const submit = event.currentTarget.querySelector('button');
    perform(submit, async () => {
      const password = $('password').value; $('password').value = '';
      const response = await fetch('https://zonr-admin.netlify.app/api/accounts/login', {method: 'POST', credentials: 'omit', cache: 'no-store',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email: $('email').value.trim(), password})});
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.token) throw new Error(response.status === 429 ? 'Too many sign-in attempts. Please wait and retry.' : 'Unable to sign in. Check your credentials.');
      token = body.token; devKey = '';
      const me = await (await api('https://zonr-admin.netlify.app/api/accounts/me')).json();
      if (me.role !== 'admin') { await fetch('https://zonr-admin.netlify.app/api/accounts/logout', {method: 'POST', headers: headers(), credentials: 'omit'}).catch(() => {}); lock(); throw new Error('This account does not have admin permission.'); }
      await load();
    });
  });
  $('key-signin').addEventListener('submit', event => {
    event.preventDefault(); const submit = event.currentTarget.querySelector('button');
    perform(submit, async () => { token = ''; devKey = $('key').value.trim(); $('key').value = '';
      if (!devKey) throw new Error('Enter your local development admin key.'); await load(); });
  });
  $('signout').addEventListener('click', () => perform($('signout'), async () => {
    try { if (token) await api('https://zonr-admin.netlify.app/api/accounts/logout', {method: 'POST'}); }
    finally { lock(); }
    message('notice', 'Signed out. This tab no longer has access to documents.');
  }));
  $('refresh').addEventListener('click', () => perform($('refresh'), load));
  $('search').addEventListener('input', render); $('filter').addEventListener('change', render);
  $('hosts-tab').addEventListener('click', () => { selectQueue('hosts'); });
  $('vehicles-tab').addEventListener('click', () => { selectQueue('vehicles'); });
  $('botchat-tab').addEventListener('click',()=>selectQueue('botchat'));
  $('support-tab').addEventListener('click', () => { selectQueue('support'); });
  $('reviews-tab').addEventListener('click', () => { selectQueue('reviews'); });
  $('entry-tab').addEventListener('click',()=>selectQueue('entry'));
  $('payments-tab').addEventListener('click', () => { selectQueue('payments'); });
  window.addEventListener('pagehide', () => { lock(); });
  // Development key access is visible only on loopback hosts, never on hosted deployments.
  $('dev-access').hidden = !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
})();
