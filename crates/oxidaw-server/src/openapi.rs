//! The OpenAPI description (ADR-0017 §6), generated from the handlers'
//! `#[utoipa::path]` attributes. Served at `/api/v1/openapi.json`; a copy
//! is committed at `docs/api/openapi.json` and a test keeps it current.

use axum::response::IntoResponse;
use utoipa::openapi::security::{HttpAuthScheme, HttpBuilder, SecurityScheme};
use utoipa::{Modify, OpenApi};

use crate::error::Problem;
use crate::{assets, auth, exports, presets, projects};

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Oxidaw API",
        description = "Accounts and storage for the Oxidaw browser DAW. Errors are RFC 9457 problem details.",
        license(name = "MIT OR Apache-2.0"),
    ),
    paths(
        crate::meta,
        auth::register,
        auth::login,
        auth::refresh,
        auth::logout,
        auth::me,
        projects::list,
        projects::get,
        projects::put,
        projects::delete,
        projects::versions,
        projects::restore,
        assets::create,
        assets::complete,
        assets::download,
        exports::create,
        exports::list,
        exports::get,
        exports::download,
        exports::delete,
        presets::list,
        presets::put,
        presets::delete,
    ),
    components(schemas(Problem)),
    modifiers(&BearerAuth),
    tags(
        (name = "meta", description = "What this server offers"),
        (name = "auth", description = "Accounts and sessions"),
        (name = "projects", description = "Projects in the account, with revision checks and history"),
        (name = "assets", description = "Imported audio, uploaded and downloaded through presigned URLs"),
        (name = "exports", description = "Rendering projects in the account to audio files on the server"),
        (name = "presets", description = "Effect presets in the account"),
    ),
)]
pub struct ApiDoc;

struct BearerAuth;

impl Modify for BearerAuth {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearer",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .bearer_format("JWT")
                    .build(),
            ),
        );
    }
}

/// The document as pretty JSON, the same text as the committed copy.
pub fn json() -> String {
    ApiDoc::openapi()
        .to_pretty_json()
        .expect("the OpenAPI document serializes")
}

pub async fn serve() -> impl IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        json(),
    )
}
