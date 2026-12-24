"use strict";
const form=document.querySelector("form");
const button=form.querySelector("button");
form.onsubmit=async e=>{
  e.preventDefault();
  button.disabled=true;
  try{
    const {key}=await (await fetch("/admin/config")).json();
    const login=await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key="+encodeURIComponent(key),{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({email:document.querySelector("#email").value,password:document.querySelector("#password").value,returnSecureToken:true})
    });
    if(!login.ok) throw Error();
    const {idToken}=await login.json();
    const result=await fetch("/admin/session",{method:"POST",headers:{Authorization:"Bearer "+idToken}});
    if(!result.ok) throw Error();
    location.replace("/admin/");
  }catch{
    form.querySelector("[role=alert]").textContent="Sign-in unavailable. Check your verified email, password and staff access.";
  }finally{document.querySelector("#password").value="";button.disabled=false}
};
button.disabled=false;
