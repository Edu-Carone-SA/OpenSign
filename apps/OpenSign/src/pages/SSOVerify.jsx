import { useEffect, useRef, useState } from "react";
import Parse from "parse";
import axios from "axios";
import { useDispatch } from "react-redux";
import { useNavigate, useSearchParams } from "react-router";
import { appInfo } from "../constant/appinfo";
import { fetchAppInfo } from "../redux/reducers/infoReducer";
import { showTenant } from "../redux/reducers/ShowTenant";
import Loader from "../primitives/Loader";
import { useTranslation } from "react-i18next";

// [ATLAS] OIDC callback page for Atlas SSO (auth.agov.app / Authentik).
// The IdP redirects here with ?code=...&state=...; we exchange the code via
// the `ssoSign` cloud function (server-side client_secret), then complete the
// same post-login flow the email/password and third-party logins use.
function SSOVerify() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const [searchParams] = useSearchParams();
  const [error, setError] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      dispatch(fetchAppInfo());
      const code = searchParams.get("code");
      const state = searchParams.get("state");
      const baseUrl = localStorage.getItem("baseUrl");
      const parseAppId = localStorage.getItem("parseAppId");
      try {
        if (!code || !state || !baseUrl || !parseAppId) {
          throw new Error(t("something-went-wrong-mssg"));
        }
        const res = await Parse.Cloud.run("ssoSign", { code, state });
        const sessionToken = res?.sessionToken;
        if (!sessionToken) {
          throw new Error(t("something-went-wrong-mssg"));
        }
        const me = await axios.get(baseUrl + "users/me", {
          headers: {
            "X-Parse-Session-Token": sessionToken,
            "X-Parse-Application-Id": parseAppId
          }
        });
        await Parse.User.become(sessionToken).then(() => {
          window.localStorage.setItem("accesstoken", sessionToken);
        });
        if (me.data) {
          const _user = me.data;
          localStorage.setItem("UserInformation", JSON.stringify(_user));
          localStorage.setItem("userEmail", _user.email);
          localStorage.setItem(
            "profileImg",
            _user.ProfilePic ? _user.ProfilePic : ""
          );
        }
        // Check extended class user role and tenantId (same as Login flow)
        const extUser = await Parse.Cloud.run("getUserDetails");
        if (extUser) {
          const IsDisabled = extUser?.get("IsDisabled") || false;
          if (!IsDisabled) {
            const userRole = extUser?.get("UserRole");
            const menu =
              userRole &&
              appInfo.settings.find((menu) => menu.role === userRole);
            if (menu) {
              const extInfo = JSON.parse(JSON.stringify(extUser));
              const _role = userRole.replace("contracts_", "");
              localStorage.setItem("_user_role", _role);
              localStorage.setItem("Extand_Class", JSON.stringify([extUser]));
              localStorage.setItem("userEmail", extInfo?.Email);
              localStorage.setItem("username", extInfo?.Name);
              if (extInfo?.TenantId) {
                const tenant = {
                  Id: extInfo?.TenantId?.objectId || "",
                  Name: extInfo?.TenantId?.TenantName || ""
                };
                localStorage.setItem("TenantId", tenant?.Id);
                dispatch(showTenant(tenant?.Name));
                localStorage.setItem("TenantName", tenant?.Name);
              }
              localStorage.setItem("PageLanding", menu.pageId);
              localStorage.setItem("defaultmenuid", menu.menuId);
              localStorage.setItem("pageType", menu.pageType);
              navigate(`/${menu.pageType}/${menu.pageId}`);
              return;
            }
            throw new Error(t("role-not-found"));
          }
          throw new Error(t("do-not-access-contact-admin"));
        }
        throw new Error(t("user-not-found"));
      } catch (err) {
        console.error("err in sso verify", err);
        setError(err?.message || t("something-went-wrong-mssg"));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (error) {
      const timer = setTimeout(() => navigate("/"), 3000);
      return () => clearTimeout(timer);
    }
  }, [error, navigate]);

  return error ? (
    <div className="h-screen flex flex-col justify-center items-center p-4 text-center">
      <p className="text-base text-red-500 text-base-content font-semibold">
        {error}
      </p>
      <p className="text-xs mt-2 text-gray-500">{t("loading")}</p>
    </div>
  ) : (
    <div className="h-screen flex justify-center items-center">
      <Loader />
    </div>
  );
}

export default SSOVerify;
