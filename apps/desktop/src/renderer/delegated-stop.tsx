export function DelegatedStop({label,disabled,submit}: {
  label:string; disabled:boolean; submit:(reason:string)=>void;
}) {
  return <form aria-label={label} onSubmit={event=>{
    event.preventDefault();
    const field=event.currentTarget.elements.namedItem('reason') as HTMLInputElement;
    const reason=field.value.trim();
    if (!reason || /[\p{Cc}\p{Cf}]/u.test(reason)) {
      field.setCustomValidity('请输入有效的代停原因。');
      field.reportValidity();
      return;
    }
    if (!disabled) submit(reason);
  }}>
    <label>代停原因（将记录你的身份和原因）<input name="reason" required maxLength={240} disabled={disabled}
      onInput={event=>event.currentTarget.setCustomValidity('')}/></label>
    <button type="submit" disabled={disabled}>{label}</button>
  </form>;
}
