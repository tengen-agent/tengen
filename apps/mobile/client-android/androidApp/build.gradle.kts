import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.androidApplication)
    alias(libs.plugins.composeCompiler)
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
    }
}
dependencies {
    implementation(project(":shared"))

    implementation(libs.androidx.activity.compose)

    implementation(libs.compose.uiToolingPreview)
    debugImplementation(libs.compose.uiTooling)
}

android {
    namespace = "org.tengen.android"
    compileSdk = libs.versions.android.compileSdk.get().toInt()

    defaultConfig {
        applicationId = "org.tengen.android"
        minSdk = libs.versions.android.minSdk.get().toInt()
        targetSdk = libs.versions.android.targetSdk.get().toInt()
        versionCode = providers.gradleProperty("tengenAndroidVersionCode").get().toInt()
        versionName = providers.gradleProperty("tengenAndroidVersionName").get()
    }
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
    signingConfigs {
        create("release") {
            storeFile = providers.environmentVariable("TENGEN_ANDROID_KEYSTORE_PATH").orNull?.let { file(it) }
            storePassword = providers.environmentVariable("TENGEN_ANDROID_KEYSTORE_PASSWORD").orNull
            keyAlias = providers.environmentVariable("TENGEN_ANDROID_KEY_ALIAS").orNull
            keyPassword = providers.environmentVariable("TENGEN_ANDROID_KEY_PASSWORD").orNull
        }
    }
    splits {
        abi {
            // CI produces the arm64 installer; local Debug builds stay universal.
            isEnable = providers.gradleProperty("tengenSplitApks").orElse("false").get().toBooleanStrict()
            reset()
            include(providers.gradleProperty("tengenAndroidAbi").get())
            isUniversalApk = false
        }
    }
    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        compose = true
    }
}

// Fail before packaging; an unsigned or freshly debug-signed APK cannot update the published app.
val releaseConfiguration = listOf(
    "TENGEN_ANDROID_KEYSTORE_PATH",
    "TENGEN_ANDROID_KEYSTORE_PASSWORD", "TENGEN_ANDROID_KEY_ALIAS", "TENGEN_ANDROID_KEY_PASSWORD"
).associateWith { providers.environmentVariable(it).orNull }
val validateTengenReleaseSigning = tasks.register("validateTengenReleaseSigning") {
    doLast {
        val missing = releaseConfiguration.filterValues { it.isNullOrEmpty() }.keys
        require(missing.isEmpty()) { "Missing Android release configuration: ${missing.joinToString()}" }
    }
}
tasks.matching { it.name == "preReleaseBuild" }.configureEach {
    dependsOn(validateTengenReleaseSigning)
}
